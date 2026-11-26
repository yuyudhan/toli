// A native subagent's task pinned to a checkout holds it (src/projects/catch-up-hold.ts checkoutHolder) only until the
// subagent finishes: its harness reports its end, or it writes its task report (the brief's Record, its last act).
// Before, a finished subagent still held the clone until the grace minutes ran out, and for good while the lead
// session that recorded it stayed open (one clone was held for over five hours). Only a subagent with no finish
// signal at all is judged on the grace minutes from when it was recorded.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkoutHolder } from "../src/projects/catch-up-hold.ts";
import { DEFAULT_STALE_TASK_MINUTES } from "../src/records/stale.ts";
import { inProcess, type Sandbox, sandbox, withProject } from "./helpers.ts";

const DISPATCHED = new Date("2026-11-22T08:00:00.000Z");
const MINUTE = 60_000;
const HOLDER = "T1's jawan AlphaShip works in it";

/** Machine m1 with project alpha and task T1, active, its native jawan AlphaShip pinned to the clone. */
function pinned(fields: Record<string, unknown> = {}): { box: Sandbox; clone: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = withProject(box, "alpha");
    box.ok(["task", "add", "alpha", "Ship a fix"]);
    const backlogFile = join(box.root, "data", "backlog.json");
    const backlog = JSON.parse(readFileSync(backlogFile, "utf8")) as { tasks: Record<string, unknown>[] };
    Object.assign(backlog.tasks[0] ?? {}, {
        status: "active",
        agent: "AlphaShip",
        dispatchedAt: DISPATCHED.toISOString(),
        workspace: { strategy: "same-branch", path: clone, branch: "main", base: "main" },
        ...fields,
    });
    writeFileSync(backlogFile, JSON.stringify(backlog));
    return { box, clone };
}

/** Who holds `clone` at `at`, asked in this process with the sandbox as the toli root. */
function holderAt(box: Sandbox, clone: string, at: Date): string | null {
    let holder: string | null = null;
    inProcess(box.root, () => {
        holder = checkoutHolder(clone, at);
    });
    return holder;
}

/** The subagent's report in state/agents (what its harness last said about it). */
function agentReport(box: Sandbox, report: Record<string, unknown>): void {
    const dir = join(box.root, "state", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "AlphaShip.json"), JSON.stringify(report));
}

/** T1's task report, written at `at`. */
function taskReport(box: Sandbox, at: Date): void {
    const dir = join(box.root, "data", "projects", "alpha", "reports");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "T1.md");
    writeFileSync(file, "# T1\n\nDone.\n");
    utimesSync(file, at, at);
}

const after = (minutes: number): Date => new Date(DISPATCHED.getTime() + minutes * MINUTE);

describe("checkoutHolder: a native subagent holds its checkout until it finishes", () => {
    test("one recorded from a live lead session holds while it works and frees the clone once it reports its end", () => {
        const { box, clone } = pinned({ agentSession: { agent: "AlphaShip", pid: process.pid } });
        expect(holderAt(box, clone, after(300))).toBe(HOLDER);
        agentReport(box, { pid: process.pid, at: after(20).toISOString(), endedAt: after(20).toISOString() });
        expect(holderAt(box, clone, after(21))).toBeNull();
    });

    test("one recorded from a live lead session frees the clone once it writes its task report, not hours later", () => {
        const { box, clone } = pinned({ agentSession: { agent: "AlphaShip", pid: process.pid } });
        taskReport(box, after(30));
        expect(holderAt(box, clone, after(31))).toBeNull();
        expect(holderAt(box, clone, after(300))).toBeNull();
    });

    test("one reporting on its own activity frees the clone at its task report, not when its last report lapses", () => {
        const { box, clone } = pinned();
        agentReport(box, { at: after(10).toISOString() });
        expect(holderAt(box, clone, after(11))).toBe(HOLDER);
        taskReport(box, after(12));
        expect(holderAt(box, clone, after(13))).toBeNull();
    });

    test("one with no harness report frees the clone at its task report, not when the grace minutes run out", () => {
        const { box, clone } = pinned();
        expect(holderAt(box, clone, after(2))).toBe(HOLDER);
        taskReport(box, after(3));
        expect(holderAt(box, clone, after(4))).toBeNull();
    });

    test("a task report from before the subagent was recorded is an earlier run's: it still holds", () => {
        const { box, clone } = pinned({ agentSession: { agent: "AlphaShip", pid: process.pid } });
        taskReport(box, after(-60));
        expect(holderAt(box, clone, after(120))).toBe(HOLDER);
    });

    test("one with no finish signal at all holds only for the grace minutes after it was recorded", () => {
        const { box, clone } = pinned();
        expect(holderAt(box, clone, after(DEFAULT_STALE_TASK_MINUTES - 1))).toBe(HOLDER);
        expect(holderAt(box, clone, after(DEFAULT_STALE_TASK_MINUTES))).toBeNull();
    });
});
