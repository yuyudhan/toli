// `bin/toli claim check <KEY>...`: whether a ticket is free to work on, asked once per candidate key before a fix starts
// (docs/fleet.md "Is a ticket free?"). A key is taken when any machine has an open task about it (src/fleet/placement.ts
// namesTicket, the match `pick` and `delegate` refuse as "already on") or holds it in its release ledger (ledgeredOf,
// the match they refuse as ledgered). Every fleet machine's published queue is read, this one's included; a machine
// that does not answer is read from the last snapshot seen from it (src/fleet/fleet-probe.ts), and the answer says so.
// A claim made only in a ticket's own comments is not visible here.
import { Args } from "../core/args.ts";
import { out, printJson, ToliError } from "../core/util.ts";
import { fleetStatus } from "./fleet-probe.ts";
import { parseKeys } from "./ledger.ts";
import { type LedgerEntry, ledgeredOf, ledgeredText, namesTicket, type OpenWork } from "./placement.ts";
import type { FleetEntry, Resources } from "./resources.ts";

const USAGE = "usage: toli claim check <KEY>... [--task <id>] [--verify] [--json]";

/** What holds a key on `machine`: its release ledger's entry or an open task; `cachedAt`: read from a stale snapshot. */
export type Holder =
    | { machine: string; by: "ledger"; entry: LedgerEntry; cachedAt?: string }
    | { machine: string; by: "task"; open: OpenWork; cachedAt?: string };

/** One key's answer: free when nothing holds it. */
export type Claim = { key: string; free: boolean; holders: Holder[] };

/** One machine's snapshot as read: its own answer now, or (unreachable) the last one seen, from `cachedAt`. */
type Snapshot = { machine: string; local: boolean; resources: Resources; cachedAt?: string };

/** The fleet as claim check reads it: a snapshot per machine that has one, and the machines with none (unknown). */
export type FleetRead = { snapshots: Snapshot[]; cached: { machine: string; at: string }[]; unread: string[] };

/** Every machine's snapshot in `entries`, an unreachable one's last seen (marked cached); none for one never seen. */
export function readFleet(entries: readonly FleetEntry[]): FleetRead {
    const snapshots: Snapshot[] = [];
    const unread: string[] = [];
    for (const entry of entries) {
        if (entry.resources !== null)
            snapshots.push({ machine: entry.machine, local: entry.local, resources: entry.resources });
        else if (entry.lastSeen !== undefined)
            snapshots.push({
                machine: entry.machine,
                local: entry.local,
                resources: entry.lastSeen,
                cachedAt: entry.lastSeen.at,
            });
        else unread.push(entry.machine);
    }
    const cached = snapshots.flatMap((snapshot) =>
        snapshot.cachedAt === undefined ? [] : [{ machine: snapshot.machine, at: snapshot.cachedAt }],
    );
    return { snapshots, cached, unread };
}

/**
 * Who holds `key` across `fleet`: every machine whose release ledger holds it (`verify`: verify work, which still goes
 * for a key only built or bundled) and every open task about it, except `ownTask`, this machine's task asking.
 */
export function claimOf(fleet: FleetRead, key: string, verify: boolean, ownTask: string | null): Claim {
    const holders = fleet.snapshots.flatMap(({ machine, local, resources, cachedAt }): Holder[] => {
        const stale = cachedAt === undefined ? {} : { cachedAt };
        const ledger = resources.queue?.ledger ?? [];
        const hit = ledger.length === 0 ? null : ledgeredOf([{ machine, ledger }], [key], verify);
        const tasks = (resources.queue?.openWork ?? []).filter(
            (open) => namesTicket(open, key) && !(local && open.task === ownTask),
        );
        return [
            ...(hit === null ? [] : [{ machine, by: "ledger" as const, entry: hit.entry, ...stale }]),
            ...tasks.map((open) => ({ machine, by: "task" as const, open, ...stale })),
        ];
    });
    return { key, free: holders.length === 0, holders };
}

/** `ABC-1 is in m2's release ledger: released in 4.2 (m7/T623)` or `ABC-1 is open on m2: m2/T4 (queued ship)`. */
export function holderText(key: string, holder: Holder): string {
    const { machine } = holder;
    const text =
        holder.by === "ledger"
            ? ledgeredText({ machine, entry: holder.entry })
            : `${key} is open on ${machine}: ${machine}/${holder.open.task} (${holder.open.status} ${holder.open.shape}${holder.open.verify === true ? " verify" : ""})`;
    return holder.cachedAt === undefined ? text : `${text} [cached: ${machine} last seen ${holder.cachedAt}]`;
}

/** The text answer: a `free:` or `taken:` line per key and holder, then what was read from cache or not at all. */
export function claimLines(claims: readonly Claim[], fleet: FleetRead): string[] {
    return [
        ...claims.flatMap((claim) =>
            claim.free
                ? [`free: ${claim.key}`]
                : claim.holders.map((holder) => `taken: ${holderText(claim.key, holder)}`),
        ),
        ...fleet.cached.map(
            ({ machine, at }) => `cached: ${machine} is unreachable; read its last snapshot from ${at}`,
        ),
        ...(fleet.unread.length === 0 ? [] : [`not read (unreachable, never seen): ${fleet.unread.join(", ")}`]),
        "not checked here: a claim in a ticket's own comments; read them before starting",
    ];
}

/**
 * `claim check <KEY>... [--task <id>] [--verify] [--json]`: each key free or taken (and by what), exit 2 when any is
 * taken. `--task` (else TOLI_TASK) names the asking task, so its own entry does not count as a claim.
 */
export async function claimCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, { values: ["task"], booleans: ["json", "verify"] });
    const [action, ...rest] = args.positional;
    if (action !== "check") throw new ToliError(USAGE);
    const keys = parseKeys(rest, USAGE);
    const ownTask = args.str("task") ?? process.env.TOLI_TASK ?? null;
    const fleet = readFleet(await fleetStatus());
    const claims = keys.map((key) => claimOf(fleet, key, args.bool("verify"), ownTask));
    if (args.bool("json")) printJson({ claims, cached: fleet.cached, unread: fleet.unread });
    else out(claimLines(claims, fleet).join("\n"));
    return claims.every((claim) => claim.free) ? 0 : 2;
}
