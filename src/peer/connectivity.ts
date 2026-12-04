// The fleet connectivity table (docs/peers.md "Heartbeat"): what this machine's heartbeat (src/peer/heartbeat.ts)
// last learned about each paired peer, kept in state/fleet/connectivity.json and updated every round, so `fleet
// status`, `pick`, `delegate`, the digest and the fleet check read who is up instead of probing over ssh. This module
// holds the state and its rules only (no network), so the fleet probes can read it without loading the listener.
import { paths } from "../core/paths.ts";
import { isJsonObject, now, readJson, waited, withLock, writeJsonAtomic } from "../core/util.ts";
import { renderTable } from "../fleet/table.ts";

/** Consecutive failed rounds after which a peer that gives no other sign of life is `down`. */
export const DOWN_AFTER = 3;
/** A ping, pull or gossip this recent still counts as a sign of life. */
export const HEARD_MS = 3 * 60_000;
/** Past this, a row no round has refreshed (the tick stopped) is not trusted by the fleet probes. */
export const STALE_MS = 10 * 60_000;

/**
 * Why a round did not get a pong. `refused`, `reset` and `tls` come back fast from a live host whose toli listener is
 * down or replaced; `timeout` and `unreachable` mean the network or the host is down; `auth` and `http` are a listener
 * that answered with an error; `no-address` and `relayed` are peers this machine never connects to.
 */
export type LinkError =
    | "timeout"
    | "unreachable"
    | "refused"
    | "reset"
    | "tls"
    | "auth"
    | "http"
    | "no-address"
    | "relayed"
    | "error";

export type LinkStatus = "up" | "degraded" | "down";

/** What one peer last answered, if it answered: its toli version and load. */
export type Pong = { version?: string; load1?: number; cpus?: number };

/** One peer's row of the table. Times are ISO strings. */
export type PeerLink = {
    status: LinkStatus;
    /** When the status became what it is. */
    since: string;
    lastAttemptAt: string;
    /** The last pong from it, or the last time it reached this machine when that is all there is. */
    lastSeenAt: string | null;
    lastError: { kind: LinkError; detail: string } | null;
    /** Round-trip time of the last pong. */
    rttMs: number | null;
    /** Rounds in a row without a pong (0 for a peer this machine never connects to that keeps reaching it). */
    misses: number;
    /** The address that answered last. */
    addr?: string;
    pong?: Pong;
    /** The last time it pinged this machine (written by the listener). */
    heardAt?: string;
    /** Another peer that saw it up recently while this machine could not (gossip in the pongs). */
    seenBy?: { machine: string; at: string };
};

/** state/fleet/connectivity.json. */
export type Connectivity = { machine: string; updatedAt: string; peers: Record<string, PeerLink> };

/** One round's result for one peer: a pong, or why there was none. */
export type Attempt =
    | { ok: true; ms: number; addr: string; pong: Pong; seen: Record<string, string> }
    | { ok: false; kind: LinkError; detail: string };

/** What a round knows about a peer besides its own attempt. */
export type Evidence = {
    /** The latest time it reached this machine on its own (a ping or a pull here). */
    heardAt: number | null;
    /** The freshest pong from another peer saying it saw this one up. */
    seenBy: { machine: string; at: string } | null;
    /** True for a peer this machine never connects to (no address, pull-only, relayed): its own signs decide. */
    passive: boolean;
};

export function readConnectivity(): Connectivity {
    const raw = readJson<unknown>(paths.fleetConnectivity(), null);
    if (!isJsonObject(raw) || !isJsonObject(raw.peers)) return { machine: "", updatedAt: "", peers: {} };
    return raw as Connectivity;
}

/** Read, change and write the table atomically, under its lock (a round and the listener both write it). */
export function updateConnectivity<T>(change: (table: Connectivity) => T): T {
    return withLock(paths.lock("fleet-connectivity"), () => {
        const table = readConnectivity();
        const result = change(table);
        writeJsonAtomic(paths.fleetConnectivity(), table);
        return result;
    });
}

/** The listener's side: `peer` just pinged this machine. */
export function noteHeard(peer: string): void {
    const at = now().toISOString();
    updateConnectivity((table) => {
        const link = table.peers[peer];
        if (link !== undefined) link.heardAt = at;
        else
            table.peers[peer] = {
                status: "up",
                since: at,
                lastAttemptAt: at,
                lastSeenAt: at,
                lastError: null,
                rttMs: null,
                misses: 0,
                heardAt: at,
            };
    });
}

/** Most telling first: anything that came back from the host says more than a silence. */
const PRIORITY: LinkError[] = ["auth", "http", "tls", "refused", "reset", "unreachable", "timeout", "error"];

/** One address's failure text, as src/peer/client.ts reports it, as a LinkError. */
function classifyOne(text: string): LinkError {
    if (/ECONNREFUSED|connection refused/i.test(text)) return "refused";
    if (/ECONNRESET|socket hang up|connection reset/i.test(text)) return "reset";
    if (/EHOSTUNREACH|ENETUNREACH|EHOSTDOWN|no route to host|network is unreachable/i.test(text)) return "unreachable";
    if (/no TLS handshake within|timed? ?out|TimeoutError|not tried, \d+ ms spent/i.test(text)) return "timeout";
    if (/certificate|self[- ]signed|CERT_|ERR_TLS|SSL|TLS|handshake|altnames/i.test(text)) return "tls";
    return "error";
}

/**
 * Why no address of a peer gave a pong, from the `addr: error; addr: error` text of an Unreachable: the most telling
 * address wins, so one address refusing while stale ones time out reads as a live host whose toli is down.
 */
export function classifyFailure(text: string): LinkError {
    const kinds = text.split("; ").map(classifyOne);
    return PRIORITY.find((kind) => kinds.includes(kind)) ?? "error";
}

/** An HTTP answer that is not a pong. */
export function classifyAnswer(status: number): LinkError {
    return status === 401 || status === 403 ? "auth" : "http";
}

/** What a failure says about the peer, for the table and the fleet probes' unreachable lines. */
export function diagnosis(kind: LinkError): string {
    switch (kind) {
        case "refused":
            return "toli service down on a live host (connection refused)";
        case "reset":
            return "toli service down or a firewall on a live host (connection reset)";
        case "tls":
            return "a live host, but not its pinned toli listener (TLS failed)";
        case "auth":
            return "toli answered but refused this machine's key";
        case "http":
            return "toli answered with an error";
        case "timeout":
            return "network or host down (no answer)";
        case "unreachable":
            return "network or host down (no route)";
        case "no-address":
            return "no address here: it reaches this machine, never the other way";
        case "relayed":
            return "reached through a relay only";
        case "error":
            return "failed";
    }
}

/** The newest of two ISO times, either possibly missing. */
function latest(a: string | null | undefined, b: string | null | undefined): string | null {
    if (a === null || a === undefined) return b ?? null;
    if (b === null || b === undefined) return a;
    return Date.parse(a) >= Date.parse(b) ? a : b;
}

/**
 * A peer's next row after one round (pure). A pong: `up`. No pong, but the peer reached this machine within
 * HEARD_MS (its own ping or pull, or a peer that saw it up): `up` for a peer this machine never connects to, else
 * `degraded` (one-way). Otherwise `degraded` until DOWN_AFTER rounds in a row, then `down`; an answer that was an
 * error (`auth`, `http`) is a listener that runs, so `degraded`, never `down`.
 */
export function nextLink(prev: PeerLink | undefined, attempt: Attempt, evidence: Evidence, at: Date): PeerLink {
    const iso = at.toISOString();
    const base = { ...prev, lastAttemptAt: iso };
    let link: PeerLink;
    if (attempt.ok) {
        link = {
            ...base,
            status: "up",
            since: iso,
            lastSeenAt: iso,
            lastError: null,
            rttMs: attempt.ms,
            misses: 0,
            addr: attempt.addr,
            pong: attempt.pong,
        };
        delete link.seenBy;
    } else {
        const heard = evidence.heardAt === null ? null : new Date(evidence.heardAt).toISOString();
        const signs = [heard, evidence.seenBy?.at ?? null].filter(
            (when): when is string => when !== null && at.getTime() - Date.parse(when) <= HEARD_MS,
        );
        const alive = signs.length > 0;
        const misses = evidence.passive && alive ? 0 : (prev?.misses ?? 0) + 1;
        const answered = attempt.kind === "auth" || attempt.kind === "http";
        const status: LinkStatus = alive
            ? evidence.passive
                ? "up"
                : "degraded"
            : answered || misses < DOWN_AFTER
              ? "degraded"
              : "down";
        link = {
            ...base,
            status,
            since: iso,
            lastSeenAt: latest(prev?.lastSeenAt, heard),
            lastError: { kind: attempt.kind, detail: attempt.detail },
            rttMs: prev?.rttMs ?? null,
            misses,
        };
        delete link.pong;
        if (evidence.seenBy !== null) link.seenBy = evidence.seenBy;
        else delete link.seenBy;
    }
    if (prev !== undefined && prev.status === link.status) link.since = prev.since;
    return link;
}

/** One round's outcome per peer, in the order pinged. */
export type RoundResult = { name: string; attempt: Attempt; passive: boolean };

/**
 * Record a round: every peer's next row, gossip from the pongs applied. A full round drops the rows of peers no longer
 * paired; a `partial` one (some peers only) keeps the others as they were. The listener's `heardAt` and the pull
 * times here (`pulledAt`, ms) count as signs of life. Returns one line per status change, for the tick log.
 */
export function recordRound(
    machine: string,
    results: RoundResult[],
    pulledAt: Record<string, number>,
    at: Date = now(),
    partial = false,
): string[] {
    const seen = gossip(results);
    return updateConnectivity((table) => {
        const changes: string[] = [];
        const peers: Record<string, PeerLink> = partial ? { ...table.peers } : {};
        for (const { name, attempt, passive } of results) {
            const prev = table.peers[name];
            const heard = [prev?.heardAt === undefined ? null : Date.parse(prev.heardAt), pulledAt[name] ?? null]
                .filter((value): value is number => value !== null && Number.isFinite(value))
                .reduce<number | null>((max, value) => (max === null || value > max ? value : max), null);
            const link = nextLink(prev, attempt, { heardAt: heard, seenBy: seen.get(name) ?? null, passive }, at);
            peers[name] = link;
            if (prev?.status !== link.status)
                changes.push(`${name} ${prev?.status ?? "new"} -> ${link.status}${whyText(link)}`);
        }
        table.machine = machine;
        table.updatedAt = at.toISOString();
        table.peers = peers;
        return changes;
    });
}

/** Per peer, the freshest `seen` claim another peer's pong made about it. */
function gossip(results: RoundResult[]): Map<string, { machine: string; at: string }> {
    const best = new Map<string, { machine: string; at: string }>();
    for (const { name: reporter, attempt } of results) {
        if (!attempt.ok) continue;
        for (const [subject, at] of Object.entries(attempt.seen)) {
            if (subject === reporter || Number.isNaN(Date.parse(at))) continue;
            const known = best.get(subject);
            if (known === undefined || Date.parse(at) > Date.parse(known.at))
                best.set(subject, { machine: reporter, at });
        }
    }
    return best;
}

/** What this machine tells a pinger: the peers it saw up within HEARD_MS, but never the pinger itself. */
export function seenUp(asker: string, at: Date = now()): Record<string, string> {
    const seen: Record<string, string> = {};
    for (const [name, link] of Object.entries(readConnectivity().peers))
        if (
            name !== asker &&
            link.status === "up" &&
            link.lastSeenAt !== null &&
            at.getTime() - Date.parse(link.lastSeenAt) <= HEARD_MS
        )
            seen[name] = link.lastSeenAt;
    return seen;
}

/** `: <diagnosis> (<detail>)`, plus who saw it, or nothing for a row that is up with no error. */
function whyText(link: PeerLink): string {
    if (link.lastError === null) return "";
    return `: ${diagnosis(link.lastError.kind)}${link.seenBy === undefined ? "" : `; ${link.seenBy.machine} saw it up ${agoText(link.seenBy.at)}`}`;
}

/** `12 s ago`, `3 min ago`, or `never` for no time at all. */
export function agoText(iso: string | null, at: Date = now()): string {
    if (iso === null) return "never";
    const ms = at.getTime() - Date.parse(iso);
    return ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s ago` : `${waited(ms)} ago`;
}

/** A peer's row when a round refreshed it within STALE_MS, else null: an old table says nothing about now. */
export function freshLink(name: string, at: Date = now()): PeerLink | null {
    const link = readConnectivity().peers[name];
    if (link === undefined || at.getTime() - Date.parse(link.lastAttemptAt) > STALE_MS) return null;
    return link;
}

/**
 * Why the fleet probes should not try `name` at all, or null: its heartbeat row is fresh and `down`. The text says
 * what the heartbeat found (a dead toli on a live host, or a host that is gone), and since when.
 */
export function heartbeatDown(name: string, at: Date = now()): string | null {
    const link = freshLink(name, at);
    if (link?.status !== "down") return null;
    const kind = link.lastError?.kind ?? "error";
    return `${diagnosis(kind)} (heartbeat: ${link.misses} missed in a row, down since ${link.since}, last seen ${agoText(link.lastSeenAt, at)}${link.seenBy === undefined ? "" : `; ${link.seenBy.machine} saw it up ${agoText(link.seenBy.at, at)}`})`;
}

/** The table's rows, peer by peer. */
function connectivityRows(table: Connectivity, at: Date): string[][] {
    return Object.entries(table.peers)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, link]) => [
            name,
            link.status,
            agoText(link.since, at).replace(/ ago$/, ""),
            agoText(link.lastSeenAt, at),
            link.rttMs === null ? "-" : `${link.rttMs} ms`,
            String(link.misses),
            link.pong?.version ?? "-",
            link.pong?.load1 === undefined ? "-" : `${link.pong.load1.toFixed(1)}/${link.pong.cpus ?? "?"}`,
            whyText(link).replace(/^: /, ""),
        ]);
}

const HEADER = ["peer", "status", "for", "last seen", "rtt", "misses", "toli", "load", "why"];

/** `fleet connectivity` and `peer ping`: when the last round ran, then one row per peer. */
export function connectivityText(table: Connectivity, at: Date = now()): string[] {
    if (table.updatedAt === "")
        return ["no heartbeat round yet: the minute tick pings every paired peer (`bin/toli peer ping` runs one now)"];
    return [
        `heartbeat from ${table.machine}, last round ${agoText(table.updatedAt, at)}:`,
        ...renderTable(HEADER, connectivityRows(table, at), HEADER.length),
    ];
}

/** `heartbeat: 5 up, 1 degraded, 1 down`, for `fleet status`; null before the first round. */
export function connectivitySummary(table: Connectivity): string | null {
    if (table.updatedAt === "") return null;
    const counts = new Map<LinkStatus, number>();
    for (const link of Object.values(table.peers)) counts.set(link.status, (counts.get(link.status) ?? 0) + 1);
    const parts = (["up", "degraded", "down"] as const).flatMap((status) =>
        counts.has(status) ? [`${counts.get(status)} ${status}`] : [],
    );
    return `heartbeat: ${parts.join(", ") || "no peers"} (bin/toli fleet connectivity)`;
}
