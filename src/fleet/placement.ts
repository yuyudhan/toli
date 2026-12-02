// What `pick` and `delegate` check before placing work on a machine beyond its queue depth (docs/sardars.md
// "Placement checks"): each machine publishes with its queue in `resources --json` (`Placement`, beside `full` and
// `declines`) its own memory floor and disk emergency level, the clones a live jawan holds for a branch-per-task
// project, its open work (each queued, active or held task's ticket key and brief hash), so the same work is never
// placed on a second machine, and its release ledger (the ticket keys a release rail recorded as built, bundled,
// verified or released, src/fleet/ledger.ts), so work already in a release is never placed again. A machine on an
// older toli publishes none of these; the checks needing them pass it.
import { createHash } from "node:crypto";
import type { Shape } from "../records/backlog.ts";
import type { FleetEntry, Resources } from "./resources.ts";

/** A task status counted as open work: waiting for a jawan, worked on, or waiting for an answer. */
export const OPEN_STATUSES = ["queued", "active", "held"] as const;
export type OpenStatus = (typeof OPEN_STATUSES)[number];

/**
 * The placement fields of a machine's queue: `minMemAvailableMB` (its capacity.minMemAvailableMB), `diskEmergencyGB`
 * (the free disk under which its disk keeper deletes build output in use), `busyClones`, `openWork` and `ledger`.
 */
export type Placement = {
    minMemAvailableMB?: number;
    diskEmergencyGB?: number;
    busyClones?: BusyClone[];
    openWork?: OpenWork[];
    ledger?: LedgerEntry[];
};

/** How far a release rail took a ticket: built on its line, bundled into a release, verified there, or released. */
export const LEDGER_STATES = ["built", "bundled", "verified", "released"] as const;
export type LedgerState = (typeof LEDGER_STATES)[number];

/**
 * One ticket key in a machine's release ledger (`bin/toli ledger add`): its project there, how far it got, and, when
 * given, the release it is in and the task that built it. `at`: when it was last recorded.
 */
export type LedgerEntry = {
    key: string;
    project: string;
    state: LedgerState;
    release?: string;
    task?: string;
    at: string;
};

/**
 * One open task as its machine publishes it. `ticket`: the Jira-style key of its title, else of its brief
 * (`ticketKey`); `keys`: every key it is about (`placingKeys`: each key of its title, else its brief's first), only
 * when that is more than `ticket`; `briefHash`: its brief's hash (`briefHash`). When another machine delegated it:
 * `from`, the delegator (`<machine>` or, with `--for`, its task's fleet id `<machine>/T<n>`), and `key`, the
 * delegation key it arrived under (a retry of that delegation is the receiver's to answer,
 * src/fleet/delegation-receive.ts).
 */
export type OpenWork = {
    task: string;
    project: string;
    status: OpenStatus;
    shape: Shape;
    verify?: true;
    ticket?: string;
    keys?: string[];
    briefHash?: string;
    from?: string;
    key?: string;
};

/** A branch-per-task project's clone that a live jawan holds, and who: a new task there waits for it to land. */
export type BusyClone = { project: string; holder: string };

/** The work `pick` or `delegate` is about to place, as `duplicateOf` compares it. */
export type Placing = {
    project: string;
    shape: Shape;
    verify: boolean;
    ticket: string | null;
    briefHash: string | null;
    /** This machine, and the `--for` task the work is placed for, if any. */
    self: string;
    forTask?: string;
    /** `delegate`'s delegation key: a copy of it on the target is the receiver's to answer. */
    key?: string;
};

/** A Jira-style key: a project key of 2-10 capitals and digits starting with a letter, `-`, a number. */
const TICKET = /\b([A-Z][A-Z0-9]{1,9})-(\d+)\b/g;
/** Prefixes of the same shape that name standards and formats, never tickets (`SHA-256`, `UTF-8`, `ISO-8601`). */
const NOT_TICKETS: Record<string, true> = {
    ADR: true,
    AES: true,
    CVE: true,
    ECMA: true,
    HTTP: true,
    IEEE: true,
    IPV4: true,
    IPV6: true,
    ISO: true,
    RFC: true,
    RSA: true,
    SHA: true,
    TLS: true,
    UTF: true,
    UCS: true,
};

/** The first ticket key in `texts`, searched in order (a task's title, then its brief); null when none has one. */
export function ticketKey(...texts: string[]): string | null {
    for (const text of texts)
        for (const match of text.matchAll(TICKET)) if (NOT_TICKETS[match[1] ?? ""] !== true) return match[0];
    return null;
}

/** Every distinct ticket key in `text`, in order of first appearance. */
export function ticketKeys(text: string): string[] {
    const keys = new Set<string>();
    for (const match of text.matchAll(TICKET)) if (NOT_TICKETS[match[1] ?? ""] !== true) keys.add(match[0]);
    return [...keys];
}

/** Whether `text` is exactly one ticket key (`ABC-123`; `SHA-256` and its kind are not). */
export function isTicketKey(text: string): boolean {
    const keys = ticketKeys(text);
    return keys.length === 1 && keys[0] === text;
}

/**
 * The ticket keys of work being placed, as the release ledgers are checked against them: every key in its title, or
 * when the title names none the first key of its brief (a brief also names keys it only refers to).
 */
export function placingKeys(title: string, brief: string): string[] {
    const inTitle = ticketKeys(title);
    if (inTitle.length > 0) return inTitle;
    const first = ticketKey(brief);
    return first === null ? [] : [first];
}

/**
 * A task id in a brief, with the `<word>/` before it (a machine or a folder). The receiver of a delegation rewrites
 * the ids in its brief (src/fleet/delegation-receive.ts), so the hash reads every id as the same token.
 */
const BRIEF_TASK_ID = /(?:\b[\w.-]+\/)?\bT\d+\b/g;

/** The hash of a brief, with its task ids, trailing spaces and surrounding blank lines left out. */
export function briefHash(brief: string): string {
    const normal = brief
        .replace(BRIEF_TASK_ID, "T#")
        .replace(/[ \t]+$/gm, "")
        .trim();
    return createHash("sha256").update(normal).digest("hex").slice(0, 16);
}

/**
 * Why `resources`' machine is past its own memory floor or disk emergency level; null when neither, or unpublished. A
 * machine that could not measure its memory (total 0) says so in its own reasons and is not judged by it.
 */
export function thresholdReason(resources: Resources): string | null {
    const floor = resources.queue?.minMemAvailableMB;
    if (floor !== undefined && resources.memTotalMB > 0 && resources.memAvailableMB < floor)
        return `memory ${resources.memAvailableMB} MB available, under its ${floor} MB floor`;
    const low = resources.queue?.diskEmergencyGB;
    if (low !== undefined && resources.diskFreeGB < low)
        return `disk ${resources.diskFreeGB} GB free, under its ${low} GB emergency level`;
    return null;
}

/** Why `project`'s clone on `resources`' machine takes no new task now (a live jawan holds it); null when it does. */
export function busyCloneReason(resources: Resources, project: string): string | null {
    const busy = resources.queue?.busyClones?.find((clone) => clone.project === project);
    return busy === undefined
        ? null
        : `projects/${project} is busy: ${busy.holder} on another task branch (branch-per-task: a new task waits for it)`;
}

/**
 * Why `resources`' machine cannot fit one build of `project`, which needs `needMB` (`project set --build-memory`): its
 * RAM less its own memory floor (none published: no floor) is less (src/fleet/build-memory.ts); null when it fits. A
 * machine that could not measure its memory (total 0) is not judged by it.
 */
export function buildMemoryReason(resources: Resources, project: string, needMB: number): string | null {
    if (resources.memTotalMB <= 0) return null;
    const floor = resources.queue?.minMemAvailableMB ?? 0;
    const affordable = resources.memTotalMB - floor;
    return needMB <= affordable
        ? null
        : `${project} needs ${needMB} MB for one build (project set ${project} --build-memory), more than its ` +
              `${resources.memTotalMB} MB of RAM less its ${floor} MB floor leaves (${affordable} MB)`;
}

/** Another machine's open task that is the same work as `work`; `ticket`: the key both name, when matched by it. */
export type Duplicate = { machine: string; open: OpenWork; by: "ticket" | "brief"; ticket?: string };

/**
 * The first open task on another machine of `entries` (never this one: its own task is the work being placed) that
 * is `work` again: the same project, shape and kind (verify work or not), and the same ticket key or brief hash. Left
 * out: a copy on `target` that arrived under `work.key` (the same delegation sent again, which its receiver returns as
 * the task it already made); for the brief, any task this machine delegated (one lead sending the same brief twice
 * means it, such as one brief split across machines); for the ticket too, a task this machine delegated for the same
 * `--for` task (a slice or split of that task's own work).
 */
export function duplicateOf(entries: FleetEntry[], work: Placing, target?: string): Duplicate | null {
    const ownSplit = work.forTask === undefined ? null : `${work.self}/${work.forTask}`;
    for (const entry of entries) {
        if (entry.local || entry.resources === null) continue;
        for (const open of entry.resources.queue?.openWork ?? []) {
            if (open.project !== work.project || open.shape !== work.shape || (open.verify === true) !== work.verify)
                continue;
            if (entry.machine === target && work.key !== undefined && open.key === work.key) continue;
            if (ownSplit !== null && open.from === ownSplit) continue;
            if (work.ticket !== null && namesTicket(open, work.ticket))
                return { machine: entry.machine, open, by: "ticket", ticket: work.ticket };
            const delegatedHere = open.from?.split("/")[0] === work.self;
            if (work.briefHash !== null && open.briefHash === work.briefHash && !delegatedHere)
                return { machine: entry.machine, open, by: "brief" };
        }
    }
    return null;
}

/** Whether open task `open` is about ticket `key`: its published ticket, or another of its keys. */
export function namesTicket(open: OpenWork, key: string): boolean {
    return open.ticket === key || open.keys?.includes(key) === true;
}

/** `already on m2: m2/T4 (queued) has ABC-123` or `... has the same brief`. */
export function duplicateText(duplicate: Duplicate): string {
    const what = duplicate.by === "ticket" ? (duplicate.ticket ?? duplicate.open.ticket ?? "") : "the same brief";
    return `already on ${duplicate.machine}: ${duplicate.machine}/${duplicate.open.task} (${duplicate.open.status}) has ${what}`;
}

/** A ticket key of the work being placed that a machine's release ledger holds. */
export type Ledgered = { machine: string; entry: LedgerEntry };

/** One machine's published release ledger. */
export type MachineLedger = { machine: string; ledger: readonly LedgerEntry[] };

/** The release ledgers `entries` publish (this machine's too: a rail may place work itself). */
export function fleetLedgers(entries: readonly FleetEntry[]): MachineLedger[] {
    return entries.flatMap((entry): MachineLedger[] => {
        const ledger = entry.resources?.queue?.ledger;
        return ledger === undefined || ledger.length === 0 ? [] : [{ machine: entry.machine, ledger }];
    });
}

/**
 * The first of `keys` (the work's ticket keys, `placingKeys`) that a release ledger in `ledgers` holds: that ticket is
 * already built on a release line, so placing it again builds it twice. Keys are compared whatever the project, as a
 * Jira key names one ticket everywhere. Verify work (`verify`) still goes for a key only built or bundled, which the
 * rail is waiting to see verified; once verified or released no work of it goes.
 */
export function ledgeredOf(
    ledgers: readonly MachineLedger[],
    keys: readonly string[],
    verify: boolean,
): Ledgered | null {
    for (const key of keys)
        for (const { machine, ledger } of ledgers)
            for (const entry of ledger) {
                if (entry.key !== key) continue;
                if (verify && (entry.state === "built" || entry.state === "bundled")) continue;
                return { machine, entry };
            }
    return null;
}

/** `ABC-123 is in m1's release ledger: released in 4.2 (m7/T623)`. */
export function ledgeredText(hit: Ledgered): string {
    const { entry } = hit;
    const release = entry.release === undefined ? "" : ` in ${entry.release}`;
    const task = entry.task === undefined ? "" : ` (${entry.task})`;
    return `${entry.key} is in ${hit.machine}'s release ledger: ${entry.state}${release}${task}`;
}

function isLedgerState(value: unknown): value is LedgerState {
    return LEDGER_STATES.some((state) => state === value);
}

/** Parse a release ledger (`queue.ledger` of another machine's `resources --json`, or data/ledger.json's entries). */
export function parseLedger(raw: unknown, field = "queue.ledger"): LedgerEntry[] {
    if (!Array.isArray(raw)) throw new Error(`field ${field} is not a list`);
    return raw.map((item: unknown) => {
        if (typeof item !== "object" || item === null) throw new Error(`field ${field} holds a non-object`);
        const fields = new Map(Object.entries(item));
        const text = (key: string): string | undefined => {
            const value: unknown = fields.get(key);
            if (value === undefined) return undefined;
            if (typeof value !== "string") throw new Error(`field ${field}.${key} is not a string`);
            return value;
        };
        const key = text("key");
        const project = text("project");
        const at = text("at");
        const state: unknown = fields.get("state");
        if (key === undefined || project === undefined || at === undefined || !isLedgerState(state))
            throw new Error(`field ${field} needs key, project, at and a state (${LEDGER_STATES.join(", ")})`);
        const release = text("release");
        const task = text("task");
        return {
            key,
            project,
            state,
            ...(release === undefined ? {} : { release }),
            ...(task === undefined ? {} : { task }),
            at,
        };
    });
}

function isStringList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isOpenStatus(value: unknown): value is OpenStatus {
    return OPEN_STATUSES.some((status) => status === value);
}

/** Parse `queue.openWork` from another machine's `resources --json`, rejecting anything not shaped like it. */
function parseOpenWork(raw: unknown): OpenWork[] {
    if (!Array.isArray(raw)) throw new Error("field queue.openWork is not a list");
    return raw.map((item: unknown) => {
        if (typeof item !== "object" || item === null) throw new Error("field queue.openWork holds a non-object");
        const fields = new Map(Object.entries(item));
        const text = (key: string): string | undefined => {
            const value: unknown = fields.get(key);
            if (value === undefined) return undefined;
            if (typeof value !== "string") throw new Error(`field queue.openWork.${key} is not a string`);
            return value;
        };
        const task = text("task");
        const project = text("project");
        const status: unknown = fields.get("status");
        const shape = text("shape");
        if (
            task === undefined ||
            project === undefined ||
            !isOpenStatus(status) ||
            (shape !== "ship" && shape !== "scout")
        )
            throw new Error("field queue.openWork needs task, project, an open status and a shape");
        const verify: unknown = fields.get("verify");
        if (verify !== undefined && verify !== true) throw new Error("field queue.openWork.verify must be true");
        const ticket = text("ticket");
        const keys: unknown = fields.get("keys");
        if (keys !== undefined && !isStringList(keys))
            throw new Error("field queue.openWork.keys is not a list of strings");
        const hash = text("briefHash");
        const from = text("from");
        const key = text("key");
        return {
            task,
            project,
            status,
            shape,
            ...(verify === true ? { verify } : {}),
            ...(ticket === undefined ? {} : { ticket }),
            ...(keys === undefined ? {} : { keys }),
            ...(hash === undefined ? {} : { briefHash: hash }),
            ...(from === undefined ? {} : { from }),
            ...(key === undefined ? {} : { key }),
        };
    });
}

/** Parse `queue.busyClones` from another machine's `resources --json`. */
function parseBusyClones(raw: unknown): BusyClone[] {
    if (!Array.isArray(raw)) throw new Error("field queue.busyClones is not a list");
    return raw.map((item: unknown) => {
        if (typeof item !== "object" || item === null) throw new Error("field queue.busyClones holds a non-object");
        const project: unknown = Reflect.get(item, "project");
        const holder: unknown = Reflect.get(item, "holder");
        if (typeof project !== "string" || typeof holder !== "string")
            throw new Error("field queue.busyClones needs project and holder");
        return { project, holder };
    });
}

/** The placement fields of another machine's queue (`parts`, its fields); each is absent when it published none. */
export function parsePlacement(parts: Map<string, unknown>): Placement {
    const amount = (key: "minMemAvailableMB" | "diskEmergencyGB"): number | undefined => {
        const value = parts.get(key);
        if (value === undefined) return undefined;
        if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
            throw new Error(`field queue.${key} is not a number`);
        return value;
    };
    const minMem = amount("minMemAvailableMB");
    const emergency = amount("diskEmergencyGB");
    const busy = parts.get("busyClones");
    const open = parts.get("openWork");
    const ledger = parts.get("ledger");
    return {
        ...(minMem === undefined ? {} : { minMemAvailableMB: minMem }),
        ...(emergency === undefined ? {} : { diskEmergencyGB: emergency }),
        ...(busy === undefined ? {} : { busyClones: parseBusyClones(busy) }),
        ...(open === undefined ? {} : { openWork: parseOpenWork(open) }),
        ...(ledger === undefined ? {} : { ledger: parseLedger(ledger) }),
    };
}
