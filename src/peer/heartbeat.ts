// The heartbeat (docs/peers.md "Heartbeat"): every minute tick pings each active paired peer over the same signed
// HTTPS channel messages use (`POST /v1/ping`, a control envelope), and the listener answers with a pong. No ssh is
// involved. Each round's outcome goes into the connectivity table (src/peer/connectivity.ts), which the fleet probes
// read instead of probing a peer the heartbeat found down.
//
//   ping  {machine, version, at}                   signed by the sender's key, like every control request
//   pong  {machine, version, at, echo, load1, cpus, seen}
//
// `seen` names the peers the answering machine saw up within the last few minutes (gossip): a peer this machine cannot
// reach that another one just saw is a broken path between the two, not a dead host.
import { availableParallelism, loadavg } from "node:os";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import { loadMachine } from "../core/config.ts";
import { codeRoot, paths } from "../core/paths.ts";
import { isJsonObject, now, out, printJson, readJson } from "../core/util.ts";
import type { Pullers } from "../jobs/pull.ts";
import { causeText, plainCause } from "./cause.ts";
import { controlEnvelope, postPeer, Unreachable } from "./client.ts";
import {
    type Attempt,
    classifyAnswer,
    classifyFailure,
    connectivityText,
    noteHeard,
    type Pong,
    type RoundResult,
    readConnectivity,
    recordRound,
    seenUp,
} from "./connectivity.ts";
import { json, readControl, routes } from "./server.ts";
import { loadPeers, type Peer, pushable, requirePeer } from "./store.ts";

/** One ping's whole budget, every address included: a peer that cannot answer in it missed this round. */
const PING_MS = 10_000;

routes.set("POST /v1/ping", async (request, context) => {
    const control = await readControl(request, context, "ping");
    if (control instanceof Response) return control;
    noteHeard(control.peer.name);
    const body = parseBody(control.envelope.body);
    return json({
        machine: context.name,
        version: context.version,
        at: now().getTime(),
        echo: typeof body.at === "number" ? body.at : null,
        load1: Math.round((loadavg()[0] ?? 0) * 100) / 100,
        cpus: availableParallelism(),
        seen: seenUp(control.peer.name),
    });
});

function parseBody(text: string): Record<string, unknown> {
    try {
        const value: unknown = JSON.parse(text);
        return isJsonObject(value) ? value : {};
    } catch {
        return {};
    }
}

function toliVersion(): string {
    return readJson<{ version?: string }>(join(codeRoot(), "package.json"), {}).version ?? "unknown";
}

/** The pong's fields this machine keeps, each only when it has the expected type. */
function pongOf(value: Record<string, unknown>): { pong: Pong; seen: Record<string, string> } {
    const pong: Pong = {};
    if (typeof value.version === "string") pong.version = value.version;
    if (typeof value.load1 === "number") pong.load1 = value.load1;
    if (typeof value.cpus === "number") pong.cpus = value.cpus;
    const seen: Record<string, string> = {};
    if (isJsonObject(value.seen))
        for (const [name, at] of Object.entries(value.seen)) if (typeof at === "string") seen[name] = at;
    return { pong, seen };
}

/**
 * Ping one peer. A listener from before the heartbeat answers 404: it is up, only without a pong (its version is
 * then whatever its hello said at pairing).
 */
export async function pingPeer(peer: Peer, machine: string, version: string): Promise<Attempt> {
    try {
        const answer = await postPeer(
            peer,
            "/v1/ping",
            controlEnvelope(peer, "ping", { machine, version, at: now().getTime() }),
            PING_MS,
        );
        if (answer.status === 200) return { ok: true, ms: answer.ms, addr: answer.addr, ...pongOf(answer.value) };
        if (answer.status === 404)
            return {
                ok: true,
                ms: answer.ms,
                addr: answer.addr,
                pong: peer.version === undefined ? {} : { version: peer.version },
                seen: {},
            };
        const reason = typeof answer.value.error === "string" ? answer.value.error : `HTTP ${answer.status}`;
        return { ok: false, kind: classifyAnswer(answer.status), detail: `${answer.addr}: ${reason}` };
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (error instanceof Unreachable) return { ok: false, kind: classifyFailure(detail), detail };
        return { ok: false, kind: "error", detail };
    }
}

/** What a round does for a peer this machine never connects to: nothing on the wire, its own signs decide. */
function passiveAttempt(peer: Peer): Attempt {
    if (peer.via !== undefined)
        return { ok: false, kind: "relayed", detail: `messages go through ${peer.via}; it pulls them there` };
    return { ok: false, kind: "no-address", detail: "no address here; it pulls from this machine" };
}

/**
 * One heartbeat round: ping every active peer this machine connects to, all at once, and record the outcome (with
 * the peers it only hears from) in state/fleet/connectivity.json. Returns one line per status change. `only` limits
 * the round to those peers (`peer ping <peer>`); the others keep their rows.
 */
export async function heartbeatRound(only: readonly string[] = []): Promise<string[]> {
    const machine = loadMachine().name;
    const version = toliVersion();
    const peers = loadPeers().filter(
        (peer) => peer.status === "active" && (only.length === 0 || only.includes(peer.name)),
    );
    const results: RoundResult[] = await Promise.all(
        peers.map(async (peer) => {
            // A pull-only peer is still pinged when it has an address: it may answer, and its pulls decide if not.
            const attempt = peer.addrs.length > 0 ? await pingPeer(peer, machine, version) : passiveAttempt(peer);
            return { name: peer.name, attempt, passive: !pushable(peer) };
        }),
    );
    const pullers = readJson<Pullers>(paths.pullers(), {});
    return recordRound(machine, results, pullers, now(), only.length > 0);
}

/**
 * `peer ping [<peer>...] [--json] [--verbose]`: a heartbeat round now (all peers, or the named ones), then the table,
 * then for each peer this round could not reach the plain cause and the next step (src/peer/cause.ts); `--verbose`
 * adds each one's raw error.
 */
export async function pingCommand(argv: string[]): Promise<void> {
    const args = new Args(argv, { booleans: ["json", "verbose"] });
    const only = args.positional;
    for (const name of only) requirePeer(name);
    const changes = await heartbeatRound(only);
    const table = readConnectivity();
    if (args.bool("json")) {
        printJson(table);
        return;
    }
    for (const change of changes) out(`changed: ${change}`);
    for (const line of connectivityText(table)) out(line);
    const verbose = args.bool("verbose");
    for (const [name, link] of Object.entries(table.peers)) {
        if (link.status === "up" || link.lastError === null || (only.length > 0 && !only.includes(name))) continue;
        const cause = plainCause(link.lastError.detail, name);
        if (cause !== null) out(`${name}: ${causeText(cause, link.lastError.detail, verbose, "  ")}`);
        else if (verbose) out(`${name}: raw: ${link.lastError.detail}`);
    }
}
