// What waits in the outbox and what was given up (docs/peers.md "The queue"): `outbox list|cancel|expire`, the
// "waiting to send" lines `fleet status` and the digest show, each peer's waiting state `peer list` and `peer status`
// show, and the waiting alerts the tick posts once per target and age threshold (1 hour, 1 day, then each further day
// until STALE_DAYS, when the alert escalates once and the reminders stop; the items are flagged stale from then on).
// Nothing is dropped silently: a cancelled, expired or refused item moves to state/outbox/cancelled/ with its reason,
// and an inbox item lists it.
import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Args, parseMinutes } from "../core/args.ts";
import { coordinatorTarget, hasMachine, loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, out, printJson, readJson, ToliError, waited, warn, withLock, writeJsonAtomic } from "../core/util.ts";
import { activePeer } from "../peer/store.ts";
import { answerCancelled } from "../records/delegated-answer.ts";
import { addInboxItem } from "../records/inbox.ts";
import { stopUnrecordedReports } from "../records/report-refusal.ts";
import type { OutboxItem } from "./outbox.ts";
import { type Queued, queuedItems, sendingItems, waitingItems } from "./outbox-queue.ts";
import { readRetries } from "./outbox-retries.ts";
import type { Pullers } from "./pull.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How long `outbox cancel` waits for a send in flight (an item claimed by a live process: a flush, an announce's send)
 * to end before it leaves that item alone; a send gives up on an unreachable peer well within this.
 */
const CANCEL_WAIT_MS = 60_000;
const CANCEL_POLL_MS = 250;

/**
 * Days after which what waits for a target is stale: its waiting alert escalates, once, instead of re-notifying each
 * day, and `outbox list`, `peer list` and the waiting lines flag it.
 */
export const STALE_DAYS = 3;

/** An item given up, as kept in state/outbox/cancelled/. */
export type Cancelled = OutboxItem & { cancelledAt: string; reason: string };

/** A machine's coordinator by fleet name (else "the coordinator"): where its untargeted results wait to go. */
export function coordinatorLabelFor(machine: Machine): string {
    return coordinatorTarget(machine)?.name ?? "the coordinator";
}

/** This machine's coordinatorLabelFor, "the coordinator" when it has no machine config. */
function coordinatorLabel(): string {
    return hasMachine() ? coordinatorLabelFor(loadMachine()) : "the coordinator";
}

/** The machine a queued item waits for: its target, or (`coordinator`, coordinatorLabel) a worker's results. */
export function waitingFor(item: OutboxItem, coordinator: string): string {
    return item.to?.name ?? coordinator;
}

function ageOf(item: OutboxItem): number {
    return now().getTime() - (item.queuedAt ?? now().getTime());
}

function stale(item: OutboxItem): boolean {
    return ageOf(item) >= STALE_DAYS * DAY_MS;
}

/**
 * Move queued `<id>.json` files to cancelled/ with `reason` (a file being sent right now is skipped: it is not
 * queued), then post one inbox item here listing them. `each` gives a file its own reason (a peer's refusal of that
 * item), kept in place of `reason` and listed under it. A delegated task's report refused as unrecorded stops its
 * reports to that machine (src/records/report-refusal.ts); a repeat of that refusal is cancelled without a new alert.
 * Returns the ids moved.
 */
export function cancelItems(files: string[], reason: string, each?: ReadonlyMap<string, string>): string[] {
    const moved: Array<{ id: string; item: OutboxItem; why: string }> = [];
    withLock(paths.lock("outbox-cancel"), () => {
        const dir = paths.outboxDir();
        const cancelled = paths.outboxCancelledDir();
        for (const file of files) {
            const claimed = join(dir, `${file}.cancelling-${process.pid}`);
            try {
                renameSync(join(dir, file), claimed);
            } catch {
                continue;
            }
            const item = readJson<OutboxItem | null>(claimed, null);
            if (item !== null) {
                const why = each?.get(file) ?? reason;
                const kept: Cancelled = { ...item, cancelledAt: now().toISOString(), reason: why };
                writeJsonAtomic(join(cancelled, file), kept);
                moved.push({ id: file.replace(/\.json$/, ""), item, why });
            }
            rmSync(claimed, { force: true });
        }
    });
    const coordinator = coordinatorLabel();
    const alerts = moved.flatMap(({ id, item, why }) => {
        answerCancelled(id, item);
        const stopped = stopUnrecordedReports(item, why);
        if (stopped === "repeat") return [];
        const line = `- ${id}: ${item.kind ?? "inbox"} to ${waitingFor(item, coordinator)}: ${item.title.slice(0, 120)}`;
        return [[line, ...(why === reason ? [] : [`  ${why}`]), ...(stopped === null ? [] : [`  ${stopped}`])]];
    });
    const count = alerts.length;
    if (count > 0)
        addInboxItem(
            loadMachine().name,
            `${count} outbox item${count === 1 ? "" : "s"} not sent: ${reason}`.slice(0, 200),
            [
                `These were not delivered and will not be retried (${reason}). They are kept in state/outbox/cancelled/.`,
                "",
                ...alerts.flat(),
            ].join("\n"),
        );
    return moved.map(({ id }) => id);
}

/**
 * The queued items for `target` (a machine name). A worker's untargeted results count while `target` is its
 * coordinator and an active paired peer: they travel that peer's link (HTTPS, its relay, or its pull). A peer revoked
 * or never paired leaves them out, so they go over ssh as before rather than being cancelled with its items.
 */
export function itemsFor(target: string): Queued[] {
    const coordinator = activePeer(target) === undefined ? undefined : coordinatorLabel();
    return queuedItems().filter(({ item }) => (item.to?.name ?? coordinator) === target);
}

/** One line per machine something waits for: `3 to m2, oldest 2 d`, with `, stale` past STALE_DAYS. */
export function waitingLines(): string[] {
    const byTarget = new Map<string, { count: number; oldest: number }>();
    const coordinator = coordinatorLabel();
    for (const { item } of waitingItems()) {
        const target = waitingFor(item, coordinator);
        const entry = byTarget.get(target) ?? { count: 0, oldest: 0 };
        entry.count += 1;
        entry.oldest = Math.max(entry.oldest, ageOf(item));
        byTarget.set(target, entry);
    }
    return [...byTarget].map(
        ([target, { count, oldest }]) =>
            `${count} to ${target}, oldest ${waited(oldest)}${oldest >= STALE_DAYS * DAY_MS ? ", stale" : ""}`,
    );
}

/**
 * What waits for one target, as `peer list` and `peer status` show it: how many items (a send in flight included), the
 * oldest's age, whether it is stale, the failed delivery tries since the target last answered
 * (src/jobs/outbox-retries.ts), and when it last asked here for what waits for it (a pull; null: never).
 */
export type WaitingState = {
    count: number;
    oldestAt: string;
    age: string;
    stale: boolean;
    failures: number;
    lastError: string | null;
    lastTryAt: string | null;
    lastPulledAt: string | null;
};

/** Every target something waits for, with its WaitingState. */
export function waitingStates(): Map<string, WaitingState> {
    const retries = readRetries();
    const pullers = readJson<Pullers>(paths.pullers(), {});
    const coordinator = coordinatorLabel();
    const states = new Map<string, WaitingState>();
    for (const { item } of waitingItems()) {
        const target = waitingFor(item, coordinator);
        const known = states.get(target);
        if (known !== undefined) {
            known.count += 1;
            continue;
        }
        const retry = retries[target];
        const pulledAt = pullers[target];
        states.set(target, {
            count: 1,
            oldestAt: new Date(now().getTime() - ageOf(item)).toISOString(),
            age: waited(ageOf(item)),
            stale: stale(item),
            failures: retry?.failures ?? 0,
            lastError: retry?.lastError ?? null,
            lastTryAt: retry?.lastAt ?? null,
            lastPulledAt: pulledAt === undefined ? null : new Date(pulledAt).toISOString(),
        });
    }
    return states;
}

/** The thresholds an age has crossed: 0 for 1 hour, 1 for 1 day, n for n days. */
function threshold(ms: number): number {
    if (ms < HOUR_MS) return -1;
    return ms < DAY_MS ? 0 : Math.floor(ms / DAY_MS);
}

/**
 * The tick's waiting alerts: one inbox item here per target whose oldest item crossed a new threshold (1 hour, 1 day,
 * each further day), recorded in state/outbox-alerts.json so it fires once. At STALE_DAYS the alert escalates instead:
 * it asks for the user's decision, and is the last one for that target. Each alert says how the route stands: the
 * failed tries and last error, and when the target last pulled here, so a peer that neither answers nor pulls shows as
 * such (T1407). A target with nothing waiting is cleared; an item a send has claimed right now still waits, so a send
 * in flight never re-arms the alerts (T1407). Returns the alerts posted.
 */
export function postWaitingAlerts(): string[] {
    return withLock(paths.lock("outbox-alerts"), () => {
        const fired = readJson<Record<string, number>>(paths.outboxAlerts(), {});
        const byTarget = new Map<string, Queued[]>();
        const coordinator = coordinatorLabel();
        for (const queued of waitingItems()) {
            const target = waitingFor(queued.item, coordinator);
            byTarget.set(target, [...(byTarget.get(target) ?? []), queued]);
        }
        const posted: string[] = [];
        const retries = readRetries();
        const pullers = readJson<Pullers>(paths.pullers(), {});
        for (const target of Object.keys(fired)) if (!byTarget.has(target)) delete fired[target];
        for (const [target, items] of byTarget) {
            const oldest = items[0]?.item;
            if (oldest === undefined) continue;
            const age = ageOf(oldest);
            const level = Math.min(threshold(age), STALE_DAYS);
            if (level < 0 || (fired[target] ?? -1) >= level) continue;
            fired[target] = level;
            const messages = `${items.length} message${items.length === 1 ? "" : "s"}`;
            const escalated = level === STALE_DAYS;
            const title = escalated
                ? `escalated: ${messages} to ${target} undelivered for ${waited(age)}`
                : `${messages} to ${target} waiting ${waited(age)}`;
            const next = escalated
                ? `Stale: nothing reached ${target} in ${STALE_DAYS} days, and this is the last reminder. Put it to the user: keep waiting, fix the route (bin/toli peer list shows the failed tries and the last error), or give up on them.`
                : "They go out by themselves, in order, once it is reachable (or when it announces itself).";
            const retry = retries[target];
            const pulledAt = pullers[target];
            const tries =
                retry === undefined
                    ? "no failed try recorded"
                    : `${retry.failures} failed tr${retry.failures === 1 ? "y" : "ies"} since ${retry.since}, last: ${retry.lastError}`;
            const pulled =
                pulledAt === undefined
                    ? `${target} never pulled here`
                    : `${target} last pulled here ${waited(now().getTime() - pulledAt)} ago`;
            addInboxItem(
                loadMachine().name,
                title,
                [
                    `${title} (oldest: ${oldest.kind ?? "inbox"} "${oldest.title.slice(0, 120)}").`,
                    `Route: ${tries}; ${pulled}.`,
                    next,
                    `See them: bin/toli outbox list --to ${target}. Give up on them: bin/toli outbox cancel --to ${target}.`,
                ].join("\n"),
            );
            posted.push(title);
        }
        writeJsonAtomic(paths.outboxAlerts(), fired);
        return posted;
    });
}

function list(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json", "cancelled"], values: ["to"] });
    args.maxPositional(0);
    const to = args.str("to");
    const coordinator = coordinatorLabel();
    if (args.bool("cancelled")) {
        const dir = paths.outboxCancelledDir();
        const kept = existsSync(dir)
            ? readdirSync(dir)
                  .filter((file) => file.endsWith(".json"))
                  .sort()
                  .map((file) => ({
                      id: file.replace(/\.json$/, ""),
                      ...readJson<Cancelled>(join(dir, file), {} as Cancelled),
                  }))
                  .filter((entry) => to === undefined || waitingFor(entry, coordinator) === to)
            : [];
        if (args.bool("json")) printJson(kept.map(({ body: _body, ...entry }) => entry));
        else if (kept.length === 0) out("nothing cancelled");
        else
            for (const entry of kept)
                out(`${entry.id}\t${waitingFor(entry, coordinator)}\t${entry.cancelledAt}\t${entry.reason}`);
        return;
    }
    // What a live process is sending right now first (a dead one's claim is back in the queue), then the queue.
    const items = [
        ...sendingItems().map((entry) => ({ ...entry, state: "sending" as const })),
        ...queuedItems().map((entry) => ({ ...entry, state: "queued" as const })),
    ].filter(({ item }) => to === undefined || waitingFor(item, coordinator) === to);
    const rows = items.map((entry) => ({
        id: entry.file.replace(/\.json$/, ""),
        to: waitingFor(entry.item, coordinator),
        kind: entry.item.kind ?? "inbox",
        title: entry.item.title,
        queuedAt: entry.item.queuedAt === undefined ? null : new Date(entry.item.queuedAt).toISOString(),
        age: waited(ageOf(entry.item)),
        stale: stale(entry.item),
        state: entry.state,
        pid: "pid" in entry ? entry.pid : undefined,
    }));
    if (args.bool("json")) {
        printJson(rows);
        return;
    }
    if (rows.length === 0) {
        out("the outbox is empty");
        return;
    }
    for (const row of rows) {
        const state = `${row.pid === undefined ? row.state : `${row.state} (pid ${row.pid})`}${row.stale ? ", stale" : ""}`;
        out(`${row.id}\t${row.to}\t${row.kind}\t${row.age}\t${state}\t${row.title.slice(0, 80)}`);
    }
}

/**
 * `outbox cancel <id> | --to <machine>`. An item a live process is sending right now cannot be moved, so cancel waits
 * (up to CANCEL_WAIT_MS) for that send to end: the item is then delivered, or back in the queue and cancelled. One still
 * being sent after that is named, never reported as not queued (T1407).
 */
function cancel(argv: string[]): void {
    const args = new Args(argv, { values: ["to", "why"] });
    args.maxPositional(1);
    const id = args.positional[0]?.replace(/\.json$/, "");
    const to = args.str("to");
    if ((id === undefined) === (to === undefined))
        throw new ToliError("usage: toli outbox cancel <id> | --to <machine>");
    const coordinator = coordinatorLabel();
    const wanted = ({ file, item }: Queued) =>
        id !== undefined ? file === `${id}.json` : waitingFor(item, coordinator) === to;
    const deadline = Date.now() + CANCEL_WAIT_MS;
    let sending = sendingItems().filter(wanted);
    if (sending.length > 0)
        warn(
            `waiting for the send in flight (pid ${[...new Set(sending.map((entry) => entry.pid))].join(", ")}) to end`,
        );
    while (sending.length > 0 && Date.now() < deadline) {
        Bun.sleepSync(CANCEL_POLL_MS);
        sending = sendingItems().filter(wanted);
    }
    const stillSending = sending.map(({ file, pid }) => `${file.replace(/\.json$/, "")} (pid ${pid})`);
    const files = queuedItems()
        .filter(wanted)
        .map(({ file }) => file);
    if (files.length === 0) {
        if (stillSending.length > 0)
            throw new ToliError(
                `still being sent, so not cancelled: ${stillSending.join(", ")}; run it again once that send ends`,
            );
        throw new ToliError(id !== undefined ? `no queued item ${id}` : `nothing queued for ${to}`);
    }
    const moved = cancelItems(files, `cancelled here${args.str("why") ? `: ${args.str("why")}` : ""}`);
    out(`cancelled ${moved.length} item${moved.length === 1 ? "" : "s"}: ${moved.join(", ")}`);
    const missed = [
        ...stillSending,
        ...files.map((file) => file.replace(/\.json$/, "")).filter((left) => !moved.includes(left)),
    ];
    if (missed.length > 0) warn(`still being sent, so not cancelled: ${missed.join(", ")}`);
}

function expire(argv: string[]): void {
    const args = new Args(argv, { values: ["older"] });
    args.maxPositional(0);
    const raw = args.str("older");
    const days = raw === undefined ? undefined : /^(\d+)d$/.exec(raw)?.[1];
    const minutes = days !== undefined ? Number(days) * 24 * 60 : parseMinutes(raw);
    if (minutes === undefined) throw new ToliError("usage: toli outbox expire --older <N>d (or minutes)");
    const files = queuedItems()
        .filter(({ item }) => ageOf(item) > minutes * 60_000)
        .map(({ file }) => file);
    if (files.length === 0) {
        out(`nothing queued is older than ${raw}`);
        return;
    }
    const moved = cancelItems(files, `expired: queued more than ${raw}`);
    out(`expired ${moved.length} item${moved.length === 1 ? "" : "s"}: ${moved.join(", ")}`);
}

/** `outbox list|cancel|expire`; returns false for any other subcommand (pull.ts handles pull, pending, ack). */
export function outboxAdminCommand(sub: string | undefined, rest: string[]): boolean {
    if (sub === "list") list(rest);
    else if (sub === "cancel") cancel(rest);
    else if (sub === "expire") expire(rest);
    else return false;
    return true;
}
