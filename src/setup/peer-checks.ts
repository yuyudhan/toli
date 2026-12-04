// doctor's peer messaging lines (src/setup/doctor.ts, docs/peers.md): the identity's secrets stay private to this
// user, the listener runs on the active runtime when `peer.listen` is on and its own private addresses reach it (a
// firewall that drops inbound connections leaves it running but unreachable), the pinned @noble/curves is installed
// for pairing, and no peer marked pull-only has stopped pulling. Warnings only (but secrets readable by others):
// messaging over ssh works without.
import { createConnection } from "node:net";
import { bunArgv } from "../core/bun-argv.ts";
import { paths } from "../core/paths.ts";
import { readJson, run } from "../core/util.ts";
import type { Pullers } from "../jobs/pull.ts";
import { splitHostPort } from "../peer/bind.ts";
import { nobleLocation } from "../peer/deps.ts";
import { hasIdentity, loadIdentity, looseSecrets } from "../peer/identity.ts";
import type { ListenerRecord } from "../peer/server.ts";
import { loadPeers } from "../peer/store.ts";
import { listenerProblem, liveListener } from "../peer/supervise.ts";
import type { Check } from "./doctor.ts";
import { introduceChecks } from "./introduce-checks.ts";

/** A peer marked pull-only that has not pulled here for longer than this has likely stopped pulling. */
const PULL_ONLY_QUIET_MINUTES = 10;

/** How long one self-probe connection, or the firewall query, may take: a dropped packet never answers at all. */
const SELF_PROBE_MS = 3_000;

/**
 * One TCP connection attempt: it connected; something answered with a refusal or reset (`code`); or nothing answered
 * in time (a firewall that drops, or a userspace VPN such as NetBird on macOS, which never loops a connection to the
 * machine's own tunnel address back to it, so silence proves nothing).
 */
export type ProbeOutcome = { kind: "connected" } | { kind: "refused"; code: string } | { kind: "silent" };

/** Open a TCP connection to `host:port` and close it at once. */
export type Connect = (host: string, port: number, timeoutMs: number) => Promise<ProbeOutcome>;

export const tcpConnect: Connect = (host, port, timeoutMs) => {
    const { promise, resolve } = Promise.withResolvers<ProbeOutcome>();
    const socket = createConnection({ host, port });
    const settle = (outcome: ProbeOutcome) => {
        clearTimeout(timer);
        socket.destroy();
        resolve(outcome);
    };
    const timer = setTimeout(() => settle({ kind: "silent" }), timeoutMs);
    socket.once("connect", () => settle({ kind: "connected" }));
    socket.once("error", (error: NodeJS.ErrnoException) =>
        settle({ kind: "refused", code: error.code ?? error.message }),
    );
    return promise;
};

/**
 * Why the macOS application firewall drops inbound connections to the Bun running toli, or null when it does not (or
 * this is not macOS). The self-probe alone may miss it: a connection from the machine itself need not pass that
 * firewall. `socketfilterfw` answers these queries without sudo.
 */
export function macFirewallBlock(bun: string): string | null {
    if (process.platform !== "darwin") return null;
    const result = run(
        [
            "/usr/libexec/ApplicationFirewall/socketfilterfw",
            "--getglobalstate",
            "--getblockall",
            "--getappblocked",
            bun,
        ],
        { timeoutMs: SELF_PROBE_MS },
    );
    if (result.code !== 0 || !/Firewall is enabled/.test(result.stdout)) return null;
    if (/block all state set to enabled/.test(result.stdout))
        return "the macOS firewall blocks all incoming connections";
    return /is blocked\./.test(result.stdout) ? `the macOS firewall blocks incoming connections to ${bun}` : null;
}

/**
 * Whether peers can reach a running listener: connect to each non-loopback address it bound (its NetBird and LAN
 * addresses), all at once and SELF_PROBE_MS each, and ask the OS firewall (`firewall`, macFirewallBlock by default)
 * about the Bun it runs. A warning, with the platform's fix, when the firewall blocks it or an address refuses: the
 * listener runs but inbound is unreachable. Null when it bound no non-loopback address (nothing to probe; reaching a
 * loopback says nothing about inbound connections).
 */
export async function inboundCheck(
    running: ListenerRecord,
    connect: Connect = tcpConnect,
    firewall: (bun: string) => string | null = macFirewallBlock,
): Promise<Check | null> {
    const targets = running.addrs
        .map((addr) => ({ addr, ...splitHostPort(addr, running.port) }))
        .filter(({ host }) => host !== "::1" && !host.startsWith("127.") && !host.startsWith("::ffff:127."));
    if (targets.length === 0) return null;
    // The Bun the listener runs: the one running toli (src/core/bun-argv.ts), which the macOS firewall allows or blocks.
    const [bun] = bunArgv([]);
    const outcomes = await Promise.all(
        targets.map(async (target) => ({ ...target, outcome: await connect(target.host, target.port, SELF_PROBE_MS) })),
    );
    const refused = outcomes.flatMap(({ addr, outcome }) =>
        outcome.kind === "refused" ? [`${addr} refused it (${outcome.code})`] : [],
    );
    const blocked = firewall(bun);
    const reasons = blocked === null ? refused : [blocked, ...refused];
    if (reasons.length > 0) {
        const fix =
            process.platform === "darwin"
                ? `on macOS allow incoming connections for bun in System Settings > Network > Firewall > Options, or: sudo /usr/libexec/ApplicationFirewall/socketfilterfw --add ${bun} --unblockapp ${bun}`
                : `on Linux open TCP ${running.port}: sudo ufw allow ${running.port}/tcp, or sudo firewall-cmd --permanent --add-port=${running.port}/tcp && sudo firewall-cmd --reload`;
        return {
            level: "warn",
            name: "peer-inbound",
            detail: `the listener runs but ${reasons.join("; ")}: inbound unreachable, probably a firewall (peers' sends fail until it is open); ${fix}`,
        };
    }
    const connected = outcomes.filter(({ outcome }) => outcome.kind === "connected").map(({ addr }) => addr);
    const silent = outcomes.filter(({ outcome }) => outcome.kind === "silent").map(({ addr }) => addr);
    return {
        level: "ok",
        name: "peer-inbound",
        detail: [
            ...(connected.length > 0 ? [`reachable on ${connected.join(", ")}`] : []),
            ...(silent.length > 0
                ? [`${silent.join(", ")} not provable from this machine (no local answer, as with a userspace VPN)`]
                : []),
        ].join("; "),
    };
}

/**
 * A configured listener that is down (or stuck on a replaced runtime) is a warning: peers fall back to ssh or pull.
 * A running one is also probed from its own addresses (inboundCheck).
 */
async function listenerChecks(): Promise<Check[]> {
    const problem = listenerProblem();
    if (problem !== null) return [{ level: "warn", name: "peer-listener", detail: problem }];
    const running = liveListener();
    if (running === null)
        return [{ level: "ok", name: "peer-listener", detail: "off (this machine pulls from its peers)" }];
    const listening: Check = {
        level: "ok",
        name: "peer-listener",
        detail: `running (pid ${running.pid}) on ${running.addrs.join(", ") || "no private address yet"}`,
    };
    const inbound = await inboundCheck(running);
    return inbound === null ? [listening] : [listening, inbound];
}

/**
 * A peer marked pull-only (`inbound: false`) is never pushed to by a send, only by the tick's retry: one that no longer
 * pulls was likely marked by a pull made while its listener was off (an older toli's announce does not clear that), or
 * is asleep. Null when every pull-only peer pulled here within PULL_ONLY_QUIET_MINUTES.
 */
function pullOnlyCheck(): Check | null {
    const asked = readJson<Pullers>(paths.pullers(), {});
    const quiet = loadPeers()
        .filter((peer) => peer.status === "active" && peer.inbound === false && peer.via === undefined)
        .map((peer) => ({ name: peer.name, at: asked[peer.name] }))
        .filter(({ at }) => at === undefined || Date.now() - at > PULL_ONLY_QUIET_MINUTES * 60_000);
    if (quiet.length === 0) return null;
    const lines = quiet.map(({ name, at }) =>
        at === undefined
            ? `${name} (never pulled here)`
            : `${name} (last pull ${Math.round((Date.now() - at) / 60_000)} min ago)`,
    );
    return {
        level: "warn",
        name: "peer-pull-only",
        detail: `marked pull-only (a send to it only queues for its pull) but not pulling here: ${lines.join(", ")}; if its listener runs, the mark is stale: run \`bin/toli peer pull\` there once to clear it`,
    };
}

export async function peerChecks(): Promise<Check[]> {
    const checks: Check[] = [];
    if (!hasIdentity())
        checks.push({
            level: "warn",
            name: "peer",
            detail: "no peer identity: bin/toli peer init (the listener makes it too)",
        });
    else {
        const loose = looseSecrets();
        checks.push(
            loose.length === 0
                ? {
                      level: "ok",
                      name: "peer",
                      detail: `identity ${loadIdentity().fingerprint.slice(0, 16)}..., secrets at 0600`,
                  }
                : { level: "fail", name: "peer", detail: `readable by others: ${loose.join(", ")} (chmod 600 them)` },
            ...(await listenerChecks()),
        );
        const pullOnly = pullOnlyCheck();
        if (pullOnly !== null) checks.push(pullOnly);
        checks.push(...introduceChecks());
    }
    checks.push(
        nobleLocation() === null
            ? {
                  level: "warn",
                  name: "peer-deps",
                  detail: `@noble/curves missing (pairing needs it): bun install --production --frozen-lockfile in ${paths.root()}`,
              }
            : { level: "ok", name: "peer-deps", detail: "@noble/curves installed" },
    );
    return checks;
}
