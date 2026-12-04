// `bin/toli peer list` (docs/peers.md): each paired peer with its reach as the heartbeat last found it, when it was
// last seen and why it cannot be reached (src/peer/cause.ts), and what waits for it here (src/jobs/outbox-admin.ts).
import { Args } from "../core/args.ts";
import { now, out, printJson, waited } from "../core/util.ts";
import { type WaitingState, waitingStates } from "../jobs/outbox-admin.ts";
import { causeText, type PlainCause, plainCause } from "./cause.ts";
import {
    agoText,
    diagnosis,
    type LinkError,
    type LinkStatus,
    type PeerLink,
    readConnectivity,
    STALE_MS,
} from "./connectivity.ts";
import { loadPeers, type Peer, pushable, requirePeer } from "./store.ts";

/** What waits for a peer here (src/jobs/outbox-admin.ts) and when it is tried next. */
export type PeerWaiting = WaitingState & { next: string };

export function peerWaiting(peer: Peer, states: ReadonlyMap<string, WaitingState>): PeerWaiting | null {
    const state = states.get(peer.name);
    if (state === undefined) return null;
    let next = "when it pulls them";
    if (peer.status !== "active") next = `never: it is ${peer.status}`;
    else if (pushable(peer)) next = "each minute's tick, and its announce";
    else if (peer.via !== undefined) next = "each minute's tick, through its relay";
    return { ...state, next };
}

/**
 * `oldest 2 h, 5 failed tries, last: <error>; last pulled here 3 min ago; next try: <when>`, and `; stale` past
 * STALE_DAYS. When this machine last saw the peer pull says whether it collects what HTTPS cannot push (T1407).
 */
export function waitingText(waiting: PeerWaiting): string {
    const tries =
        waiting.failures === 0
            ? "no failed try yet"
            : `${waiting.failures} failed tr${waiting.failures === 1 ? "y" : "ies"}, last: ${waiting.lastError}`;
    const pulled =
        waiting.lastPulledAt === null
            ? "never pulled here"
            : `last pulled here ${waited(now().getTime() - Date.parse(waiting.lastPulledAt))} ago`;
    return `oldest ${waiting.age}, ${tries}; ${pulled}; next try: ${waiting.next}${waiting.stale ? "; stale" : ""}`;
}

/** A paired peer's reach as the heartbeat last found it (src/peer/connectivity.ts), for `peer list`. */
type Reach = {
    state: "reachable" | "degraded" | "unreachable" | "unknown";
    /** Why it is unknown: no heartbeat row yet, or a row no round refreshed lately (the tick stopped). */
    unknownWhy?: string;
    lastSeenAt: string | null;
    cause: PlainCause | null;
    /** The last failure as the heartbeat recorded it: its kind and the per-address error. */
    error: { kind: LinkError; detail: string } | null;
};

const REACH: Record<LinkStatus, Reach["state"]> = { up: "reachable", degraded: "degraded", down: "unreachable" };

/** `peer`'s reach from its heartbeat row, or null for a peer that is not active (its status says it all). */
function reachOf(peer: Peer, link: PeerLink | undefined, at: Date): Reach | null {
    if (peer.status !== "active") return null;
    if (link === undefined)
        return { state: "unknown", unknownWhy: "no heartbeat yet", lastSeenAt: null, cause: null, error: null };
    const error = link.lastError;
    const cause = error === null || link.status === "up" ? null : plainCause(error.detail, peer.name);
    if (at.getTime() - Date.parse(link.lastAttemptAt) > STALE_MS)
        return {
            state: "unknown",
            unknownWhy: `heartbeat stopped ${agoText(link.lastAttemptAt, at)}`,
            lastSeenAt: link.lastSeenAt,
            cause,
            error,
        };
    return { state: REACH[link.status], lastSeenAt: link.lastSeenAt, cause, error };
}

/**
 * One `peer list` row: name, its user's first name (`-` for none yet), its reach (reachable, degraded, unreachable or
 * unknown, from the heartbeat) and when it was last seen, or its status when it is not active, then permissions,
 * addresses, fingerprint, for an introduced pin the date it expires, and what waits for it here. A peer the heartbeat
 * cannot reach ends its row with the plain cause and the next step (src/peer/cause.ts), or the heartbeat's own words
 * when no cause fits; `verbose` adds the raw error on a line of its own.
 */
function peerLine(peer: Peer, waiting: PeerWaiting | null, link: PeerLink | undefined, verbose: boolean): string {
    const at = now();
    const reach = reachOf(peer, link, at);
    const addrs = peer.addrs.length === 0 ? "no address yet" : peer.addrs.join(", ");
    const until = peer.notAfter === undefined ? "" : `\tintroduced, until ${peer.notAfter.slice(0, 10)}`;
    const queued = waiting === null ? "" : `\twaiting ${waiting.count} (${waitingText(waiting)})`;
    const tail = `${peer.allow.join(",") || "nothing"}\t${addrs}\t${peer.fingerprint.slice(0, 16)}${until}${queued}`;
    if (reach === null) return `${peer.name}\t${peer.person ?? "-"}\t${peer.status}\t${tail}`;
    const state = reach.unknownWhy === undefined ? reach.state : `${reach.state} (${reach.unknownWhy})`;
    const seen = reach.lastSeenAt === null ? "never seen" : `last seen ${agoText(reach.lastSeenAt, at)}`;
    const row = `${peer.name}\t${peer.person ?? "-"}\t${state}\t${seen}\t${tail}`;
    if (reach.state === "reachable" || reach.error === null) return row;
    if (reach.cause !== null) return `${row}\t${causeText(reach.cause, reach.error.detail, verbose, "\t")}`;
    return `${row}\t${diagnosis(reach.error.kind)}${verbose ? `\n\traw: ${reach.error.detail}` : ""}`;
}

/** `peer list [--json] [--verbose] [--introduced-by <peer>]`. */
export function listCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json", "verbose"], values: ["introduced-by"] });
    args.maxPositional(0);
    const by = args.str("introduced-by");
    const introducer = by === undefined ? undefined : requirePeer(by).fingerprint;
    const peers = loadPeers().filter((peer) => introducer === undefined || peer.introducedBy === introducer);
    const states = waitingStates();
    const links = readConnectivity().peers;
    if (args.bool("json")) {
        const at = now();
        printJson(
            peers.map((peer) => {
                const { cert: _cert, ...shown } = peer;
                return { ...shown, reach: reachOf(peer, links[peer.name], at), waiting: peerWaiting(peer, states) };
            }),
        );
        return;
    }
    if (peers.length === 0) {
        out("no peers paired yet: bin/toli peer add <host>");
        return;
    }
    const verbose = args.bool("verbose");
    for (const peer of peers) out(peerLine(peer, peerWaiting(peer, states), links[peer.name], verbose));
}
