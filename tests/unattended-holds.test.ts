// A worker nobody sits at (`attended: false`, docs/sardars.md "Machines nobody sits at") never asks in its own
// session: each hold goes to the coordinator as it is made, its Needs-you queue, digest, wake and guidance say the
// questions went there, and the coordinator's answer releases the task and wakes the worker's lead to resume it.
import { describe, expect, test } from "bun:test";
import { inbox, type Pair, pair, type Task, tasks } from "./delegate-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

const SHIP = "How should the release ship: tag or branch?";

/** m1 is the coordinator; m2 is its worker, unattended unless `attended` says otherwise. */
function fleet(attended: "on" | "off"): Pair {
    const machines = pair();
    machines.m2.ok([
        "init",
        "--name",
        "m2",
        "--role",
        "worker",
        "--coordinator-ssh",
        "host1",
        "--coordinator-root",
        machines.m1.root,
        "--attended",
        attended,
    ]);
    withProject(machines.m2, "app");
    machines.m2.ok(["task", "add", "app", "cut the release"]);
    return machines;
}

function hold(box: Sandbox): string {
    return box.ok([
        "task",
        "hold",
        "T1",
        "--question",
        SHIP,
        "--option",
        "tag => cut v1",
        "--option",
        "branch => push",
        "--recommend",
        "1",
    ]);
}

function held(box: Sandbox): Task[] {
    return tasks(box).filter((task) => task.status === "held");
}

describe("a hold on a worker nobody sits at", () => {
    test("reaches the coordinator's Needs-you queue at once, and the coordinator's answer resumes the task", () => {
        const { m1, m2 } = fleet("off");
        expect(hold(m2)).toContain("m2/T1 hold raised to m1");
        // No tick ran: the hold went to the coordinator as it was made.
        expect(held(m1)).toMatchObject([
            {
                heldFrom: "m2/T1",
                question: `m2/T1 asks: ${SHIP}`,
                options: [
                    { choice: "tag", outcome: "cut v1" },
                    { choice: "branch", outcome: "push" },
                ],
            },
        ]);
        expect(m1.ok(["task", "answer", "m2/T1", "tag"])).toContain("m2 recorded the answer for m2/T1:");
        const [owned] = tasks(m2);
        expect(owned).toMatchObject({ id: "T1", status: "queued" });
        expect(owned?.notes.at(-1)).toBe(`Q: ${SHIP}\nA: tag (= tag) (recorded by m1's lead)`);
        // The answer wakes the worker's lead, which resumes the work.
        expect(inbox(m2).some((item) => item.title.includes("T1"))).toBe(true);
        m2.ok(["job", "tick"]);
        expect(held(m1)).toHaveLength(0);
    });

    test("is never presented as a question in its own session", () => {
        const { m2 } = fleet("off");
        hold(m2);
        const needs = m2.ok(["needs"]);
        expect(needs).toContain("Needs you (1), sent to m1: nobody sits at this machine, so never ask these here");
        expect(needs).not.toContain('reply "T1');
        expect(needs).toContain("the user answers each at m1");
        expect(JSON.parse(m2.ok(["needs", "--json"]))).toMatchObject({ total: 1, forwardedTo: "m1" });

        const digest = m2.ok(["digest"]);
        expect(digest).toContain("sent to m1");
        expect(digest).not.toContain("Ask the user");
        expect(digest).toContain("went to m1, where the user answers");

        const guidance = m2.ok(["guidance"]);
        expect(guidance).toContain("Nobody sits at this machine, so never ask a question in this session");
        expect(guidance).not.toContain("raise it batched at session start");
    });
});

describe("an attended worker (the default) is unchanged", () => {
    test("its hold waits for the tick and its session raises the queue", () => {
        const { m1, m2 } = fleet("on");
        expect(hold(m2)).not.toContain("hold raised");
        expect(held(m1)).toHaveLength(0);
        expect(m2.ok(["needs"])).toContain('reply "T1: 1"');
        expect(m2.ok(["guidance"])).toContain("raise it batched at session start");
        m2.ok(["job", "tick"]);
        expect(held(m1)).toHaveLength(1);
    });
});

describe("init --attended", () => {
    test("off is refused on the coordinator, and on clears it on a worker", () => {
        const { m1, m2 } = fleet("off");
        const refused = m1.toli(["init", "--name", "m1", "--role", "coordinator", "--attended", "off"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("--attended off applies to workers only");
        const cleared = m2.ok([
            "init",
            "--name",
            "m2",
            "--role",
            "worker",
            "--coordinator-ssh",
            "host1",
            "--coordinator-root",
            m1.root,
            "--attended",
            "on",
        ]);
        expect(cleared).not.toContain("nobody sits at it");
        expect(m2.ok(["guidance"])).toContain("raise it batched at session start");
    });
});
