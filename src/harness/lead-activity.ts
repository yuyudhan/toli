// What a live interactive lead omp is doing, as its extension sees it (.omp/extensions/toli.ts): sitting at its prompt
// (`idle`), in a turn (`turn`), or inside a tool call (`tool`, naming the longest-running one), each `since` when that
// began. One record per omp, state/lead/activity/<pid>.json, so a second interactive omp opened in toli's root never
// overwrites the registered session's. The silent-lead check (src/fleet/idle-session.ts silentSession) reads the
// registered session's record to name why its wakes go unread: blocked in a tool call such as `wait` (the wakes its
// extension takes queue behind the call as follow-ups), or at its prompt with no turn started for them.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isJsonObject, pidAlive, readJson, writeJsonAtomic } from "../core/util.ts";

export type LeadActivity = { pid: number; state: "idle" | "turn" | "tool"; tool: string | null; since: string };

const ACTIVITY_DIR = join("state", "lead", "activity");

function isState(value: unknown): value is LeadActivity["state"] {
    return value === "idle" || value === "turn" || value === "tool";
}

/** The activity omp `pid` recorded under toli root `root`; null when it recorded none or the record is malformed. */
export function readLeadActivity(root: string, pid: number): LeadActivity | null {
    const raw = readJson<unknown>(join(root, ACTIVITY_DIR, `${pid}.json`), null);
    if (!isJsonObject(raw) || raw.pid !== pid) return null;
    const { state, tool, since } = raw;
    if (!isState(state)) return null;
    if (typeof since !== "string" || Number.isNaN(Date.parse(since))) return null;
    if (tool !== null && typeof tool !== "string") return null;
    return { pid, state, tool, since };
}

/**
 * The extension's tracker: fed omp's session, turn and tool events, it writes the record whenever what the session is
 * doing changes. Tool calls may overlap; the one running longest is named, since that is the one holding the turn.
 */
export class LeadActivityTracker {
    readonly #file: string;
    readonly #root: string;
    readonly #pid: number;
    readonly #tools = new Map<string, { tool: string; since: string }>();
    #inTurn = false;
    #turnSince = "";

    constructor(root: string, pid: number) {
        this.#root = root;
        this.#pid = pid;
        this.#file = join(root, ACTIVITY_DIR, `${pid}.json`);
    }

    /** The session opened: drop the records of omp processes that are gone (a reused pid inherits none), then idle. */
    opened(at: Date): void {
        const dir = join(this.#root, ACTIVITY_DIR);
        mkdirSync(dir, { recursive: true });
        for (const file of readdirSync(dir)) {
            const recorded = Number(file.replace(/\.json$/, ""));
            if (recorded !== this.#pid && !(Number.isInteger(recorded) && recorded > 0 && pidAlive(recorded)))
                rmSync(join(dir, file), { force: true });
        }
        this.idle(at);
    }

    /** The session sits at its prompt: a turn (agent run) ended. */
    idle(at: Date): void {
        this.#tools.clear();
        this.#inTurn = false;
        this.#write({ pid: this.#pid, state: "idle", tool: null, since: at.toISOString() });
    }

    turnStarted(at: Date): void {
        this.#inTurn = true;
        this.#turnSince = at.toISOString();
        this.#writeCurrent();
    }

    toolStarted(id: string, tool: string, at: Date): void {
        this.#tools.set(id, { tool, since: at.toISOString() });
        this.#writeCurrent();
    }

    toolEnded(id: string, at: Date): void {
        if (!this.#tools.delete(id)) return;
        // Back in the turn: it is busy from now, not from when the turn began.
        this.#turnSince = at.toISOString();
        this.#writeCurrent();
    }

    #writeCurrent(): void {
        const oldest = [...this.#tools.values()].toSorted((a, b) => a.since.localeCompare(b.since))[0];
        if (oldest !== undefined)
            this.#write({ pid: this.#pid, state: "tool", tool: oldest.tool, since: oldest.since });
        else if (this.#inTurn) this.#write({ pid: this.#pid, state: "turn", tool: null, since: this.#turnSince });
    }

    #write(activity: LeadActivity): void {
        writeJsonAtomic(this.#file, activity);
    }
}
