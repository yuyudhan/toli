// Finding a paired peer that moved (docs/peers.md "Addresses that go stale"): its announce brings a new address only
// when it reaches this machine, and one that moved while this machine was away, or whose announces this machine never
// took, keeps addresses nobody answers at. At most every REFRESH_EVERY_MS the tick probes each active peer's
// addresses with its pinned certificate; for a peer none of whose addresses completes a handshake it asks where the
// mesh VPN (src/peer/discover.ts) and its fleet entry's ssh host, resolved again, say machines are now. An address
// is taken only where a TLS handshake against the pinned certificate completes and the hello there carries the pinned
// key: it goes first in config/peers.json, the old ones stay to be aged (src/peer/addr-health.ts), and peer.log and
// the inbox say so once. A name is never enough: a machine there calling itself that peer with another key changes
// nothing and is raised, once per key, as someone passing for it. Nothing is re-pinned here.
import { lookup } from "node:dns/promises";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadFleet, loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, readJson, run, withLock, writeJsonAtomic } from "../core/util.ts";
import { addInboxItem } from "../records/inbox.ts";
import { hostPort, splitHostPort } from "./bind.ts";
import { handshakes } from "./client.ts";
import { candidates, helloEach } from "./discover.ts";
import { raiseKeyMismatch } from "./first-contact.ts";
import { DEFAULT_PORT, loadPeers, type Peer, peerLog, updatePeers } from "./store.ts";

/** How often the tick looks again (every exchange of messages runs it; most return at once). */
export const REFRESH_EVERY_MS = 10 * 60 * 1000;
/** A pinned address's handshake budget, the same as a request's (src/peer/client.ts). */
const CONNECT_MS = 5_000;
/** Resolving a fleet entry's ssh host: `ssh -G`, then its name. */
const RESOLVE_MS = 3_000;
/** At most this many raised impostor keys are remembered (the oldest go first). */
const RAISED_KEPT = 200;

/** state/peer/addr-refresh.json: when the last refresh began (ms), and each `<peer> <fingerprint>` already raised. */
type RefreshState = { at?: number; raised?: string[] };

/** Where a lost peer may be now: a host and the label of the source that named it. */
type Lead = { host: string; source: string };

/** A target address asked for its hello, with what named it. */
type Target = { addr: string; host: string; port: number; source: string };

/** Claim this refresh: false while the last one began less than REFRESH_EVERY_MS ago. */
function claim(at: number): boolean {
    const file = paths.peerAddrRefresh();
    mkdirSync(dirname(file), { recursive: true });
    return withLock(paths.lock("peer-addr-refresh"), () => {
        const state = readJson<RefreshState>(file, {});
        if (state.at !== undefined && state.at <= at && at - state.at < REFRESH_EVERY_MS) return false;
        writeJsonAtomic(file, { ...state, at });
        return true;
    });
}

/** Whether `peer` showing `fingerprint` was raised before; records it when not. */
function raisedBefore(peer: string, fingerprint: string): boolean {
    const entry = `${peer} ${fingerprint}`;
    return withLock(paths.lock("peer-addr-refresh"), () => {
        const file = paths.peerAddrRefresh();
        const state = readJson<RefreshState>(file, {});
        const raised = state.raised ?? [];
        if (raised.includes(entry)) return true;
        writeJsonAtomic(file, { ...state, raised: [...raised, entry].slice(-RAISED_KEPT) });
        return false;
    });
}

/** Every address `host` resolves to now (an address resolves to itself); none when it does not within RESOLVE_MS. */
async function resolveHost(host: string): Promise<string[]> {
    const { promise: late, resolve } = Promise.withResolvers<string[]>();
    const timer = setTimeout(() => resolve([]), RESOLVE_MS);
    try {
        return await Promise.race([
            lookup(host, { all: true }).then(
                (found) => found.map((entry) => entry.address),
                () => [],
            ),
            late,
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/** The host `ssh <alias>` connects to (`ssh -G` applies the ssh config), resolved now. */
async function fleetLeads(peer: Peer): Promise<Lead[]> {
    const alias = loadFleet().machines.find((machine) => machine.name === peer.name)?.ssh ?? "";
    if (alias === "") return [];
    const result = run(["ssh", "-G", alias], { timeoutMs: RESOLVE_MS });
    const host = result.code === 0 ? /^hostname (\S+)$/m.exec(result.stdout)?.[1] : undefined;
    if (host === undefined) return [];
    return (await resolveHost(host)).map((address) => ({ host: address, source: `fleet ssh ${alias} (${host})` }));
}

/** The active peers with an address none of which completes a TLS handshake against its pinned certificate. */
async function lostPeers(): Promise<Peer[]> {
    const peers = loadPeers().filter((peer) => peer.status === "active" && peer.addrs.length > 0);
    const answered = await Promise.all(
        peers.map(async (peer) =>
            (await Promise.all(peer.addrs.map((addr) => handshakes(addr, peer.cert, CONNECT_MS)))).includes(null),
        ),
    );
    return peers.filter((_, index) => answered[index] === false);
}

/** The addresses to ask for `peer`: every lead on each port its addresses use, except those it already has. */
function targetsFor(peer: Peer, leads: readonly Lead[]): Target[] {
    const ports = [...new Set(peer.addrs.map((addr) => splitHostPort(addr, DEFAULT_PORT).port))];
    const seen = new Set(peer.addrs);
    return leads.flatMap((lead) =>
        ports.flatMap((port) => {
            const addr = hostPort(lead.host, port);
            if (seen.has(addr)) return [];
            seen.add(addr);
            return [{ addr, host: lead.host, port, source: lead.source }];
        }),
    );
}

/** Put `found` first in `peer`'s addresses, unless its pin changed meanwhile, and tell the user. */
function moveTo(peer: Peer, found: readonly Target[]): string {
    const moved = updatePeers((peers) => {
        const entry = peers.find((candidate) => candidate.name === peer.name && candidate.status === "active");
        if (entry === undefined || entry.key !== peer.key || entry.cert !== peer.cert) return false;
        entry.addrs = [...new Set([...found.map((target) => target.addr), ...entry.addrs])].slice(0, 8);
        return true;
    });
    const where = found.map((target) => `${target.addr} (found through ${target.source})`).join(", ");
    if (!moved) return `${peer.name} answers at ${where}, but its pin changed meanwhile: nothing changed`;
    const line = `address for ${peer.name} changed: it answers at ${where}; none of ${peer.addrs.join(", ")} completed a TLS handshake`;
    peerLog(line);
    addInboxItem(
        loadMachine().name,
        `address for ${peer.name} changed`,
        [
            line,
            "",
            `Its pinned key (fingerprint ${peer.fingerprint}) answered there over its pinned certificate; nothing else about it changed.`,
            "The old addresses are kept until they have failed for a day; `bin/toli peer list` shows them.",
        ].join("\n"),
    );
    return line;
}

/**
 * One refresh, at most every REFRESH_EVERY_MS: each lost peer looked for where its leads say machines are now. Returns
 * a line for the tick's log per peer found, moved or raised.
 */
export async function refreshPeerAddrs(): Promise<string[]> {
    if (!claim(now().getTime())) return [];
    const lost = await lostPeers();
    if (lost.length === 0) return [];
    const mesh: Lead[] = candidates({ netbird: false, tailscale: false, port: DEFAULT_PORT }).map((candidate) => ({
        host: candidate.address,
        source: candidate.name === candidate.address ? candidate.source : `${candidate.source} ${candidate.name}`,
    }));
    const notes: string[] = [];
    for (const peer of lost) {
        const targets = targetsFor(peer, [...mesh, ...(await fleetLeads(peer))]);
        const hellos = await helloEach(targets);
        const found: Target[] = [];
        for (const [index, target] of targets.entries()) {
            const hello = hellos[index];
            if (hello === null || hello === undefined) continue;
            if (hello.key === peer.key) {
                // The hello's key vouches for the certificate served; the address is taken only where the pinned one is.
                const closed = await handshakes(target.addr, peer.cert, CONNECT_MS);
                if (closed === null) found.push(target);
                else
                    notes.push(
                        `${peer.name} answers at ${target.addr} but not over its pinned certificate (${closed})`,
                    );
            } else if (
                hello.name === peer.name &&
                hello.key !== peer.prevKey &&
                !raisedBefore(peer.name, hello.fingerprint)
            ) {
                raiseKeyMismatch(
                    peer.name,
                    hello.fingerprint,
                    peer.fingerprint,
                    `at ${target.addr}, found through ${target.source}`,
                );
                notes.push(`someone at ${target.addr} calls itself ${peer.name} with another key: raised`);
            }
        }
        if (found.length > 0) notes.push(moveTo(peer, found));
    }
    return notes;
}
