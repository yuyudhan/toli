// T899: a delegated task its delegator already answered or dropped is never raised again on the owner. The stale-run
// sweep (the tick's re-dispatch) leaves an answered task to its lead instead of holding it with the same question
// every grace period, and the delegator's `task drop` reaches the owner, which drops its task: once, however often the
// drop is delivered.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brief, cancelled, delegated, inbox, outboxFiles, parent, tasks, trio } from "./delegate-fixture.ts";
import { ROOMY } from "./fleet-fixture.ts";
import type { Sandbox } from "./helpers.ts";
import { withProject } from "./helpers.ts";

const START = "2026-03-04T08:00:00.000Z";
const BLOCKER = "j-20260304-075900-aaaa";
const DEAD = "j-20260304-080000-bbbb";
const BRIEF = "TOLI_BRIEF v1\n\n# T1: the work\n";
/** What a run whose supervisor died with the machine records (src/jawans/death.ts orphanCause). */
const ORPHANED =
    "the supervisor exited without recording an outcome: no cause found in the journal or the logs; its harness (pid 999999) is gone too";
const CHOICES = ["--option", "a => fast", "--option", "b => slow"];

/** A `bin/toli spawn` run record on `box`, with its run dir and briefs, working in project app. */
function spawnRun(box: Sandbox, id: string, fields: Record<string, unknown>): void {
    const dir = join(box.root, "state", "jawans");
    const runDir = join(dir, id);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "brief.base.md"), BRIEF);
    writeFileSync(join(runDir, "brief.md"), BRIEF);
    writeFileSync(
        join(dir, `${id}.json`),
        JSON.stringify({
            id,
            harness: "omp",
            task: null,
            project: null,
            work: null,
            model: null,
            cwd: join(box.root, "projects", "app"),
            runDir,
            briefPath: join(runDir, "brief.md"),
            logPath: join(runDir, "output.log"),
            command: "omp",
            maxMinutes: null,
            status: "failed",
            supervisorPid: null,
            pid: null,
            exitCode: null,
            signal: null,
            startedAt: START,
            endedAt: null,
            inbox: null,
            error: null,
            ...fields,
        }),
    );
}

/**
 * m1's T1 delegated to m2 as m2/T1, whose spawn run died with m2 (one jawan slot, held by a live run, so toli's
 * re-dispatch stays queued): the tick re-dispatched it once, that run died too, and the next tick held m2/T1 with
 * toli's question, which went to m1.
 */
function heldAfterTwoDeaths() {
    const machines = delegated();
    const { m2 } = machines;
    withProject(m2, "app");
    const config = join(m2.root, "config", "machine.json");
    const current = JSON.parse(readFileSync(config, "utf8")) as Record<string, unknown>;
    writeFileSync(config, JSON.stringify({ ...current, capacity: { ...ROOMY, maxRuns: 1 } }));
    m2.stub("omp", "true");
    spawnRun(m2, BLOCKER, { status: "running", supervisorPid: process.pid, pid: process.pid });
    spawnRun(m2, DEAD, { task: "T1", project: "app", endedAt: "2026-03-04T08:10:00.000Z", error: ORPHANED });
    m2.ok(["task", "start", "T1", "--agent", DEAD], { now: START });

    m2.ok(["job", "tick"], { now: "2026-03-04T09:00:00.000Z" });
    const next = tasks(m2)[0]?.agent ?? "";
    const record = join(m2.root, "state", "jawans", `${next}.json`);
    const queued = JSON.parse(readFileSync(record, "utf8")) as Record<string, unknown>;
    expect(queued).toMatchObject({ status: "queued", resumeOf: DEAD });
    const died = {
        status: "failed",
        signal: "SIGKILL",
        error: "killed by SIGKILL",
        endedAt: "2026-03-04T09:01:00.000Z",
    };
    writeFileSync(record, JSON.stringify({ ...queued, ...died }));
    m2.ok(["job", "tick"], { now: "2026-03-04T09:30:00.000Z" });
    expect(tasks(m2)[0]?.status).toBe("held");
    expect(parent(machines.m1).delegates?.["m2/T1"]?.status).toBe("held");
    return machines;
}

/** The wakes on `box` for a new hold of m2/T1. */
function heldWakes(box: Sandbox): number {
    return inbox(box).filter((item) => item.title === "m2/T1 held: the work").length;
}

describe("the stale-run sweep never re-raises a task its delegator answered (T899)", () => {
    test("answered by the delegator, the task stays its lead's across three sweep ticks: no new hold", () => {
        const { m1, m2 } = heldAfterTwoDeaths();
        expect(heldWakes(m1)).toBe(1);
        expect(m1.ok(["task", "answer", "m2/T1", "finish it by hand"], { now: "2026-03-04T09:35:00.000Z" })).toContain(
            "m2 recorded the answer for m2/T1:",
        );
        expect(tasks(m2)[0]?.status).toBe("active");

        // The answer's grace is long over at each tick: the task is stale again, but toli raised its question already.
        for (const at of ["2026-03-04T10:00:00.000Z", "2026-03-04T10:30:00.000Z", "2026-03-04T11:00:00.000Z"]) {
            m2.ok(["job", "tick"], { now: at });
            const owned = tasks(m2)[0];
            expect(owned?.status).toBe("active");
            expect(owned?.question).toContain("after toli had re-dispatched it once");
            expect(parent(m1).delegates?.["m2/T1"]?.status).toBe("active");
            expect(heldWakes(m1)).toBe(1);
        }
        expect(readFileSync(join(m2.root, "logs", "tick.log"), "utf8").match(/T1: held/g)).toHaveLength(1);
    });
});

describe("the delegator's drop reaches the owner and closes its task (T899)", () => {
    test("a held delegated task is dropped on the owner; a replayed drop changes nothing", () => {
        const { m1, m2, down, up } = delegated();
        m2.ok(["task", "hold", "T1", "--question", "Which?", ...CHOICES]);
        expect(m2.ok(["needs"])).toContain("Which?");
        down();
        expect(m1.ok(["task", "drop", "T1"])).toContain("drop for m2/T1 queued for m2");
        expect(parent(m1).status).toBe("dropped");
        const [file] = outboxFiles(m1);
        const item = readFileSync(join(m1.root, "state", "outbox", file ?? ""), "utf8");
        up();
        m1.ok(["job", "tick"]);
        const [owned] = tasks(m2);
        expect(owned?.status).toBe("dropped");
        expect(owned?.notes.at(-1)).toBe(
            "m1/T1 was dropped by m1's lead while T1 was held: the work is given up here too",
        );
        expect(m2.ok(["needs"])).not.toContain("Which?");
        expect(parent(m1).delegates?.["m2/T1"]?.status).toBe("dropped");

        // The delivery ran there, but its exit was lost: the tick sends the same item again.
        writeFileSync(join(m1.root, "state", "outbox", file ?? ""), item);
        m1.ok(["job", "tick"]);
        expect(outboxFiles(m1)).toEqual([]);
        expect(cancelled(m1)).toEqual([]);
        const [again] = tasks(m2);
        expect(again?.status).toBe("dropped");
        expect(again?.notes.filter((note) => note.includes("was dropped by m1's lead"))).toHaveLength(1);
        expect(inbox(m2).filter((entry) => entry.title === "T1 dropped by m1")).toHaveLength(1);
    });

    test("an active delegated task is dropped on the owner, and its sweep raises nothing afterwards", () => {
        const { m1, m2 } = delegated();
        m2.ok(["task", "start", "T1", "--agent", "OwnSub"], { now: START });
        expect(m1.ok(["task", "drop", "T1"], { now: "2026-03-04T08:05:00.000Z" })).toContain("m2 dropped m2/T1 too");
        const [owned] = tasks(m2);
        expect(owned?.status).toBe("dropped");
        expect(
            readFileSync(inbox(m2).find((entry) => entry.title === "T1 dropped by m1")?.path ?? "", "utf8"),
        ).toContain("OwnSub");
        for (const at of ["2026-03-04T09:00:00.000Z", "2026-03-04T09:30:00.000Z", "2026-03-04T10:00:00.000Z"]) {
            m2.ok(["job", "tick"], { now: at });
            expect(tasks(m2)[0]?.status).toBe("dropped");
        }
        expect(inbox(m2).some((entry) => entry.title.includes("no live run"))).toBe(false);
        expect(heldWakes(m1)).toBe(0);
    });

    test("a drop sends nothing for a delegation its owner already finished, and a stranger's drop is refused", () => {
        const { m1, m2 } = delegated();
        m2.ok(["task", "done", "T1", "--commit", "d0ne"]);
        const dropped = m1.ok(["task", "drop", "T1"]);
        expect(dropped).not.toContain("dropped m2/T1 too");
        expect(dropped).not.toContain("drop for m2/T1");
        expect(outboxFiles(m1)).toEqual([]);
        expect(tasks(m2)[0]?.status).toBe("done");
        const stranger = m2.toli(["task", "answer", "T1", "[toli drop] m3/T5 was dropped there", "--from", "m3"]);
        expect(stranger.code).toBe(1);
        expect(stranger.stderr).toContain("T1 was delegated by m1, not m3");
        expect(tasks(m2)[0]?.status).toBe("done");
    });

    test("work forwarded on is dropped on its live owner; the forwarder dropping its own copy sends nothing", () => {
        const { m1, m2, m3 } = trio();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        m1.ok(["delegate", "m2", "the work", "--brief", brief(m1), "--for", "T1"]);
        m2.ok(["delegate", "m3", "forwarded work", "--brief", brief(m2), "--for", "T1"]);
        const forwarderDrop = m2.ok(["task", "drop", "T1"]);
        expect(forwarderDrop).not.toContain("dropped m3/T1 too");
        expect(forwarderDrop).not.toContain("drop for m3/T1");
        expect(tasks(m3)[0]?.status).toBe("queued");

        expect(m1.ok(["task", "drop", "T1"])).toContain("m3 dropped m3/T1 too");
        const [owned] = tasks(m3);
        expect(owned?.status).toBe("dropped");
        expect(owned?.notes.at(-1)).toBe(
            "m1/T1 was dropped by m1's lead while T1 was queued: the work is given up here too",
        );
    });
});
