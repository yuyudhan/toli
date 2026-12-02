// Placement checks (docs/sardars.md "Placement checks"): `pick` and `delegate` never place work another machine
// already has open (the same ticket key or brief), and pass over a machine that declines the project, is full, holds
// its branch-per-task clone busy, or is past its own memory or disk threshold. The fleet's snapshots are fakes (the
// ssh stub of tests/fleet-fixture.ts) or real sandboxes (tests/delegate-fixture.ts); nothing goes over the network.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { briefHash, ticketKey } from "../src/fleet/placement.ts";
import { brief, pair, tasks, trio } from "./delegate-fixture.ts";
import { ENV, fleet, m3Answers, remoteSnapshot } from "./fleet-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

// Each test runs real `bin/toli` processes against stub ssh or sandboxes: one bun start under load can use up Bun's
// 5 s default.
setDefaultTimeout(60_000);

type Pick = {
    machine: string | null;
    rejected: { machine: string; reasons: string[] }[];
    duplicate?: { machine: string; open: { task: string }; by: string };
};

/** A snapshot's empty queue with `placement`, the placement fields it publishes. */
function queue(placement: Record<string, unknown>, depth = 0): Record<string, unknown> {
    return { queue: { queued: depth, active: 0, held: 0, jawansRunning: 0, jawansQueued: 0, depth, ...placement } };
}

/** m2's snapshot: a clone of x, an empty queue, and `overrides`. */
function m2(overrides: Record<string, unknown> = {}): string {
    return remoteSnapshot("m2", { projects: ["x"], ...overrides });
}

/** Coordinator m1 with project x cloned here and m2 answering `snapshot`; `busy` queues one task here, so m2 ranks first. */
function withX(snapshot: string, busy = false): Sandbox {
    const box = fleet(snapshot);
    withProject(box, "x");
    if (busy) box.ok(["task", "add", "x", "work of this machine"]);
    return box;
}

function pickJson(box: Sandbox, args: string[]): Pick {
    const run = box.toli(["pick", ...args, "--json"], { env: ENV });
    return JSON.parse(run.stdout) as Pick;
}

const BRIEF = "TOLI_BRIEF v1\n# Fix the footer\nSee T12 and reports/T12.md.\n";

describe("ticket keys and brief hashes", () => {
    test("the first Jira-style key of the title, else of the brief; standards are not tickets", () => {
        expect(ticketKey("Fix ABC-123 and ABC-124", "XYZ-9")).toBe("ABC-123");
        expect(ticketKey("no key here", "# Port it (UTF-8, SHA-256)\nJira: XYZ-9")).toBe("XYZ-9");
        expect(ticketKey("T726 item 6", "R-1, ISO-8601, RFC-3339")).toBeNull();
    });

    test("a brief hashes the same after a receiver rewrote its task ids, and differs when its text does", () => {
        const rewritten = "TOLI_BRIEF v1\n# Fix the footer\nSee m1/T12 and reports/T40.md.  \n\n";
        expect(briefHash(rewritten)).toBe(briefHash(BRIEF));
        expect(briefHash("TOLI_BRIEF v1\n# Fix the header\n")).not.toBe(briefHash(BRIEF));
    });
});

describe("pick: work already open on another machine", () => {
    const open = (fields: Record<string, unknown>) =>
        queue({ openWork: [{ task: "T4", project: "x", status: "queued", shape: "ship", ...fields }] });

    test("the same ticket key is not placed again, naming the machine and task; --force picks anyway", () => {
        const box = withX(m2(open({ ticket: "ABC-123" })), true);
        const run = box.toli(["pick", "--project", "x", "--title", "ABC-123: fix the footer"], { env: ENV });
        expect(run.code).toBe(2);
        expect(run.stdout.trim()).toBe(
            "not placed: already on m2: m2/T4 (queued) has ABC-123; --force picks a machine anyway",
        );
        const json = pickJson(box, ["--project", "x", "--title", "ABC-123: fix the footer"]);
        expect(json).toMatchObject({ machine: null, duplicate: { machine: "m2", open: { task: "T4" }, by: "ticket" } });
        expect(box.ok(["pick", "--project", "x", "--title", "ABC-123: fix the footer", "--force"], { env: ENV })).toBe(
            "m2",
        );
    });

    test("an identical brief is not placed again; another project, shape or kind of work is", () => {
        const box = withX(m2(open({ status: "active", briefHash: briefHash(BRIEF) })), true);
        const file = join(box.root, "brief.md");
        writeFileSync(file, BRIEF.replace("T12", "T99"));
        const run = box.toli(["pick", "--project", "x", "--brief", file], { env: ENV });
        expect(run.code).toBe(2);
        expect(run.stdout.trim()).toBe(
            "not placed: already on m2: m2/T4 (active) has the same brief; --force picks a machine anyway",
        );
        withProject(box, "y");
        expect(box.ok(["pick", "--project", "y", "--brief", file], { env: ENV })).toBe("m2");
        expect(box.ok(["pick", "--project", "x", "--brief", file, "--shape", "scout"], { env: ENV })).toBe("m2");
        expect(box.ok(["pick", "--project", "x", "--brief", file, "--verify"], { env: ENV })).toBe("m2");
    });

    test("this machine's own open task is never a duplicate of itself", () => {
        const box = withX(m2(queue({}, 5)));
        box.ok(["task", "add", "x", "ABC-123: fix the footer"]);
        expect(box.ok(["pick", "--project", "x", "--title", "ABC-123: fix the footer"], { env: ENV })).toBe("m1");
    });
});

describe("pick: placement checks per machine", () => {
    test("memory under a machine's own floor or disk under its emergency level passes it over", () => {
        const box = withX(m2({ memAvailableMB: 1000, ...queue({ minMemAvailableMB: 2048 }) }));
        m3Answers(box, remoteSnapshot("m3", { projects: ["x"], diskFreeGB: 2, ...queue({ diskEmergencyGB: 5 }) }));
        const pick = pickJson(box, ["--project", "x"]);
        expect(pick.rejected).toContainEqual({
            machine: "m2",
            reasons: ["memory 1000 MB available, under its 2048 MB floor"],
        });
        expect(pick.rejected).toContainEqual({
            machine: "m3",
            reasons: ["disk 2 GB free, under its 5 GB emergency level"],
        });
        expect(pick.machine).toBe("m1");
    });

    test("a branch-per-task clone a live jawan holds passes the machine over for that project only", () => {
        const box = withX(m2(queue({ busyClones: [{ project: "x", holder: "jawan run r1 works in it" }] })), true);
        const pick = pickJson(box, ["--project", "x"]);
        expect(pick.rejected).toContainEqual({
            machine: "m2",
            reasons: [
                "projects/x is busy: jawan run r1 works in it on another task branch (branch-per-task: a new task waits for it)",
            ],
        });
        expect(pick.machine).toBe("m1");
        expect(box.ok(["pick"], { env: ENV })).toBe("m2");
    });

    test("a project's build memory need passes over a machine whose RAM less its floor cannot fit it; --force not", () => {
        // m2: 16000 MB of RAM less its 2048 MB floor leaves 13952 MB for one build; m3 has room.
        const box = withX(m2(queue({ minMemAvailableMB: 2048 })), true);
        m3Answers(
            box,
            remoteSnapshot("m3", { projects: ["x"], memTotalMB: 64_000, ...queue({ minMemAvailableMB: 2048 }) }),
        );
        box.ok(["project", "set", "x", "--build-memory", "14000"]);
        const pick = pickJson(box, ["--project", "x"]);
        expect(pick.rejected).toContainEqual({
            machine: "m2",
            reasons: [
                "x needs 14000 MB for one build (project set x --build-memory), more than its 16000 MB of RAM less its 2048 MB floor leaves (13952 MB)",
            ],
        });
        expect(pick.machine).toBe("m3");
        expect(box.ok(["pick", "--project", "x", "--force"], { env: ENV })).toBe("m2");
        // Another project, or a need that fits, places on m2 again.
        expect(box.ok(["pick"], { env: ENV })).toBe("m2");
        box.ok(["project", "set", "x", "--build-memory", "13952"]);
        expect(box.ok(["pick", "--project", "x"], { env: ENV })).toBe("m2");
    });
});

describe("resources --json publishes what the checks read with its queue", () => {
    test("its thresholds, its open tasks' ticket keys and brief hashes, and a busy branch-per-task clone", () => {
        const box = withX(m2());
        box.ok(["project", "set", "x", "--workspace", "branch-per-task"]);
        box.ok(["task", "add", "x", "ABC-123: fix the footer"]);
        const briefs = join(box.root, "data", "projects", "x", "briefs");
        mkdirSync(briefs, { recursive: true });
        writeFileSync(join(briefs, "T1.md"), BRIEF);
        const jawans = join(box.root, "state", "jawans");
        mkdirSync(jawans, { recursive: true });
        const run = {
            id: "r1",
            task: "T1",
            project: "x",
            status: "running",
            supervisorPid: process.pid,
            pid: process.pid,
            cwd: join(box.root, "projects", "x"),
            startedAt: "2026-11-10T09:00:00.000Z",
        };
        writeFileSync(join(jawans, "r1.json"), JSON.stringify(run));
        const resources = JSON.parse(box.ok(["resources", "--json"], { env: ENV })) as {
            queue: Record<string, unknown>;
        };
        expect(resources.queue.minMemAvailableMB).toBe(0);
        expect(typeof resources.queue.diskEmergencyGB).toBe("number");
        expect(resources.queue.openWork).toEqual([
            {
                task: "T1",
                project: "x",
                status: "queued",
                shape: "ship",
                ticket: "ABC-123",
                briefHash: briefHash(BRIEF),
            },
        ]);
        expect(resources.queue.busyClones).toEqual([{ project: "x", holder: "jawan run r1 works in it" }]);
    });
});

describe("delegate: placement checks", () => {
    test("work the target already has open under the same ticket is refused; the same delegation again is not", () => {
        const { m1, m2 } = pair();
        expect(m1.ok(["delegate", "m2", "ABC-123: fix the footer", "--brief", brief(m1)])).toContain(
            "delegated to m2/T1",
        );
        expect(m1.ok(["delegate", "m2", "ABC-123: fix the footer", "--brief", brief(m1)])).toContain(
            "it was already there: no second task was made",
        );
        const again = m1.toli(["delegate", "m2", "ABC-123 again", "--brief", brief(m1, "TOLI_BRIEF v1\n# other\n")]);
        expect(again.code).toBe(1);
        expect(again.stderr.trim()).toBe(
            "toli: not sent: already on m2: m2/T1 (queued) has ABC-123; --force sends it anyway",
        );
        expect(tasks(m2)).toHaveLength(1);
        expect(
            m1.ok(["delegate", "m2", "ABC-123 again", "--brief", brief(m1, "TOLI_BRIEF v1\n# other\n"), "--force"]),
        ).toContain("delegated to m2/T2");
    });

    test("an identical brief another machine delegated and still has open is refused, naming where it is", () => {
        const { m1, m3 } = trio();
        m1.ok(["delegate", "m2", "fix the footer", "--brief", brief(m1)]);
        const refused = m3.toli(["delegate", "m1", "footer, second try", "--brief", brief(m3)]);
        expect(refused.code).toBe(1);
        expect(refused.stderr.trim()).toBe(
            "toli: not sent: already on m2: m2/T1 (queued) has the same brief; --force sends it anyway",
        );
        expect(tasks(m1)).toEqual([]);
        // One lead sending the same brief twice means it (a brief split across machines).
        expect(m1.ok(["delegate", "m3", "footer, other half", "--brief", brief(m1)])).toContain("delegated to m3/T1");
    });

    test("a target that declines the project or is full is refused, naming the next machine", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        withProject(m2, "app");
        m2.ok(["lead", "decline", "app"]);
        const declined = m1.toli(["delegate", "m2", "ship it", "--brief", brief(m1), "--project", "app"]);
        expect(declined.code).toBe(1);
        expect(declined.stderr.trim()).toBe(
            "toli: not sent to m2: declines app: it takes no work of app; " +
                "next by queue: m1, this machine (bin/toli pick --project app); --force sends it anyway",
        );
        m2.ok(["lead", "decline", "app", "--clear"]);
        m2.ok(["lead", "full", "--reason", "release work only"]);
        const full = m1.toli([
            "delegate",
            "m2",
            "scout it",
            "--brief",
            brief(m1),
            "--project",
            "app",
            "--shape",
            "scout",
        ]);
        expect(full.code).toBe(1);
        expect(full.stderr).toContain("toli: not sent to m2: full: release work only (until lead full --clear); ");
        expect(tasks(m2)).toEqual([]);
        expect(
            m1.ok([
                "delegate",
                "m2",
                "scout it",
                "--brief",
                brief(m1),
                "--project",
                "app",
                "--shape",
                "scout",
                "--force",
            ]),
        ).toContain("delegated to m2/T1");
    });
});
