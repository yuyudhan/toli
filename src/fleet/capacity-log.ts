// Who changed this machine's capacity (config/machine.json `capacity`: maxRuns, buildSlots, diskKeepGB, ...) and why.
// Several hands change it: the user, the lead, a jawan sent to cool the box down, `bin/toli init` sizing the disk
// floor, and another machine's Sardar over ssh. Each change goes to logs/capacity.log as one line: when, by whom, what
// changed from what to what, and the reason. `bin/toli capacity set` makes a change and records it; an edit made by
// hand (or by a tool that writes the file itself) is spotted by the minute tick, which records it as made outside
// toli with no reason given. state/capacity-seen.json holds the capacity the log last recorded.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { cpus } from "node:os";
import { dirname } from "node:path";
import { Args } from "../core/args.ts";
import { type CapacityConfig, loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { isJsonObject, now, out, printJson, readJson, ToliError, withLock, writeJsonAtomic } from "../core/util.ts";
import { capacityFor } from "./resources.ts";

/** One capacity key whose value changed; null: not set (its default applies). */
export type CapacityChange = { key: string; from: unknown; to: unknown };

/** The actor recorded for an edit the tick found in config/machine.json without a `capacity set` behind it. */
export const OUTSIDE_TOLI = "outside toli (config/machine.json edited directly)";

/** The keys `capacity set` takes, with how each value is read; list keys are edited in config/machine.json. */
const SETTABLE: Record<string, (value: string) => unknown> = {
    maxRuns: wholeNumber,
    maxLoadPerCpu: positiveNumber,
    minMemAvailableMB: wholeNumber,
    diskKeepGB: positiveNumber,
    diskKeep: yesNo,
    diskSweepStaleMinutes: wholeNumber,
    diskLiveSweepMinutes: wholeNumber,
    cargoJobs: wholeNumber,
    buildSlots: wholeNumber,
    buildMemoryMax: wholeNumber,
    autoResume: wholeNumber,
    stallMinutes: wholeNumber,
    gateStallMinutes: wholeNumber,
    commitHookTimeoutSeconds: (value) => (value === "none" ? "none" : wholeNumber(value)),
};

function wholeNumber(value: string): number {
    if (!/^\d+$/.test(value)) throw new ToliError(`"${value}" is not a whole number`);
    return Number(value);
}

function positiveNumber(value: string): number {
    const number = Number(value);
    if (value.trim() === "" || !Number.isFinite(number) || number <= 0)
        throw new ToliError(`"${value}" is not a positive number`);
    return number;
}

function yesNo(value: string): boolean {
    if (value === "true" || value === "yes") return true;
    if (value === "false" || value === "no") return false;
    throw new ToliError(`"${value}" is not true or false`);
}

/** The capacity object of `machine`, `{}` when it has none. */
function capacityOf(machine: Partial<Machine>): Record<string, unknown> {
    return isJsonObject(machine.capacity) ? { ...machine.capacity } : {};
}

/** Every key whose value differs between `before` and `after`, in key order. */
export function capacityChanges(before: Record<string, unknown>, after: Record<string, unknown>): CapacityChange[] {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys
        .filter((key) => JSON.stringify(before[key] ?? null) !== JSON.stringify(after[key] ?? null))
        .map((key) => ({ key, from: before[key] ?? null, to: after[key] ?? null }));
}

/** `maxRuns 8 -> 7, buildSlots default -> 2` (default: the key is not set). */
export function changesText(changes: readonly CapacityChange[]): string {
    const text = (value: unknown): string => (value === null ? "default" : JSON.stringify(value));
    return changes.map(({ key, from, to }) => `${key} ${text(from)} -> ${text(to)}`).join(", ");
}

/** Who makes a change from this process: this jawan's task when it is one, else the lead or user at this machine. */
export function defaultActor(env: Record<string, string | undefined> = process.env): string {
    const task = env.TOLI_TASK ?? "";
    return task === "" ? "the lead or user on this machine" : `jawan for ${task}`;
}

/** Append one line for `changes` to logs/capacity.log and remember `capacity` as recorded. Nothing changed: no line. */
export function recordCapacityChange(
    changes: readonly CapacityChange[],
    capacity: Record<string, unknown>,
    actor: string,
    reason: string,
): void {
    if (changes.length > 0) {
        mkdirSync(dirname(paths.capacityLog()), { recursive: true });
        appendFileSync(paths.capacityLog(), `${now().toISOString()} ${actor}: ${changesText(changes)} (${reason})\n`);
    }
    mkdirSync(dirname(paths.capacitySeen()), { recursive: true });
    writeJsonAtomic(paths.capacitySeen(), capacity);
}

/**
 * The tick's check: record a capacity change made outside `capacity set` since the last recorded one, as made
 * outside toli. The first look on a machine only remembers what it finds. Returns the tick log's line, or null.
 */
export function noticeCapacityEdits(): string | null {
    if (!existsSync(paths.machine())) return null;
    return withLock(paths.lock("capacity"), () => {
        const current = capacityOf(readJson<Partial<Machine>>(paths.machine(), {}));
        if (!existsSync(paths.capacitySeen())) {
            recordCapacityChange([], current, OUTSIDE_TOLI, "");
            return null;
        }
        const changes = capacityChanges(readJson<Record<string, unknown>>(paths.capacitySeen(), {}), current);
        if (changes.length === 0) return null;
        recordCapacityChange(changes, current, OUTSIDE_TOLI, "no reason recorded");
        return `capacity changed outside toli: ${changesText(changes)} (logs/capacity.log)`;
    });
}

/**
 * Set `values` in config/machine.json `capacity` (null: remove the key, so its default applies) and record the
 * change with `actor` and `reason`, under the capacity lock. A value capacityFor refuses is never written. Returns
 * what changed.
 */
export function setCapacity(values: Record<string, unknown>, actor: string, reason: string): CapacityChange[] {
    return withLock(paths.lock("capacity"), () => {
        const machine = loadMachine();
        const before = capacityOf(machine);
        // An edit made by hand since the last record is logged as such first, so this line shows only this change.
        if (existsSync(paths.capacitySeen())) {
            const outside = capacityChanges(readJson<Record<string, unknown>>(paths.capacitySeen(), {}), before);
            if (outside.length > 0) recordCapacityChange(outside, before, OUTSIDE_TOLI, "no reason recorded");
        }
        const after: Record<string, unknown> = { ...before };
        for (const [key, value] of Object.entries(values)) {
            if (value === null) delete after[key];
            else after[key] = value;
        }
        const next: Machine = { ...machine, capacity: after as CapacityConfig };
        if (Object.keys(after).length === 0) delete next.capacity;
        capacityFor(next, Math.max(1, cpus().length));
        const changes = capacityChanges(before, after);
        if (changes.length > 0) writeJsonAtomic(paths.machine(), next);
        recordCapacityChange(changes, after, actor, reason);
        return changes;
    });
}

/** The last `count` lines of logs/capacity.log. */
export function capacityLogLines(count: number): string[] {
    if (!existsSync(paths.capacityLog())) return [];
    return readFileSync(paths.capacityLog(), "utf8").trimEnd().split("\n").filter(Boolean).slice(-count);
}

const USAGE =
    'usage: bin/toli capacity set <key>=<value>... --reason "<why>" [--by "<who>"] [--json] | capacity log [--lines <n>]';

/** `<key>=<value>` pairs of `capacity set`; `default` removes a key. */
function parsePairs(pairs: string[]): Record<string, unknown> {
    if (pairs.length === 0) throw new ToliError(USAGE);
    const values: Record<string, unknown> = {};
    for (const pair of pairs) {
        const at = pair.indexOf("=");
        const key = at > 0 ? pair.slice(0, at) : pair;
        const read = SETTABLE[key];
        if (at <= 0 || read === undefined)
            throw new ToliError(
                `capacity set takes <key>=<value> with key one of ${Object.keys(SETTABLE).join(", ")}; got "${pair}"`,
            );
        const value = pair.slice(at + 1);
        try {
            values[key] = value === "default" ? null : read(value);
        } catch (error) {
            throw new ToliError(`capacity.${key}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    return values;
}

/** `bin/toli capacity set <key>=<value>... --reason "<why>" [--by "<who>"] [--json]` and `capacity log`; exit 0. */
export function capacityCommand(argv: string[]): number {
    const [sub, ...rest] = argv;
    if (sub === "log") {
        const args = new Args(rest, { values: ["lines"] });
        args.maxPositional(0);
        const lines = Number(args.str("lines") ?? "20");
        if (!Number.isInteger(lines) || lines < 1) throw new ToliError("--lines must be a positive whole number");
        const found = capacityLogLines(lines);
        out(found.length === 0 ? "no capacity changes recorded (logs/capacity.log)" : found.join("\n"));
        return 0;
    }
    if (sub !== "set") throw new ToliError(USAGE);
    const args = new Args(rest, { booleans: ["json"], values: ["reason", "by"] });
    const reason = (args.str("reason") ?? "").trim();
    if (reason === "")
        throw new ToliError('capacity set needs --reason "<why>": the log keeps who changed what and why');
    const actor = (args.str("by") ?? "").trim() || defaultActor();
    const changes = setCapacity(parsePairs(args.positional), actor, reason);
    if (args.bool("json")) printJson({ changes, actor, reason });
    else
        out(
            changes.length === 0
                ? "capacity unchanged: every value was already set so"
                : `capacity: ${changesText(changes)} (by ${actor}: ${reason}; logs/capacity.log)`,
        );
    return 0;
}
