// A machine with an empty queue asks another lead for work only when that machine publishes queued work it can take
// (docs/sardars.md "Queues decide where work goes"): its `queue.offerable` tasks, never held, pinned or delegated-in
// work, of a project the asker has a clone of and does not decline.
import { describe, expect, test } from "bun:test";
import { editBacklog, fleet, m3Answers, remoteSnapshot, resourcesQueue, sshLog } from "./fleet-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";
import { pass, queued, T0, withTasks } from "./queues-fixture.ts";

/** The ssh calls that carried an inbox message to another machine. */
function inboxSends(box: Sandbox): string[] {
    return sshLog(box)
        .split("\n")
        .filter((line) => line.includes("inbox add"));
}

/** One queued task as a machine publishes it in `queue.openWork`. */
function openTask(task: string, project: string): Record<string, unknown> {
    return { task, project, status: "queued", shape: "ship" };
}

/**
 * `machine`'s snapshot with a clone of x and a queue `depth` deep: running jawans and held work, plus the queued tasks
 * of `openWork`, of which only those in `offerable` may be taken off it.
 */
function deepOn(machine: string, depth: number, openWork: Record<string, unknown>[], offerable: string[]): string {
    const queue = { queued: openWork.length, active: 3, held: 4, jawansRunning: 3, jawansQueued: 0, depth };
    return remoteSnapshot(machine, { projects: ["x"], queue: { ...queue, openWork, offerable } });
}

describe("asking for work", () => {
    test("publishes as offerable only the queued tasks another lead may take", () => {
        const box = withTasks(queued(0), 4);
        editBacklog(box, (tasks) => {
            const t1 = tasks.find((task) => task.id === "T1");
            if (t1 === undefined) throw new Error("no T1");
            t1.delegatedBy = { machine: "m3", task: "T9", id: `m3-${T0}`, key: "key", at: T0 };
        });
        box.ok(["task", "pin", "T2"]);
        box.ok(["task", "hold", "T3", "--question", "which one?", "--option", "a => do a", "--option", "b => do b"]);
        expect(resourcesQueue(box).offerable).toEqual(["T4"]);
    });

    test("asks no one when the deep queue holds no queued task this machine can take", async () => {
        // m2 is 5 deep but its queued tasks are pinned or delegated there: none is offerable.
        const box = fleet(deepOn("m2", 5, [openTask("T7", "x"), openTask("T8", "x")], []));
        withProject(box, "x");
        expect(await pass(box, T0)).toBeNull();
        expect(inboxSends(box)).toEqual([]);
    });

    test("asks only a machine with offerable work of a project this machine takes", async () => {
        // m2 (6 deep) offers work of y (no clone here) and x (declined here); m3 (4 deep) offers x as well.
        const box = fleet(deepOn("m2", 6, [openTask("T7", "y"), openTask("T8", "x")], ["T7", "T8"]));
        withProject(box, "x");
        box.ok(["lead", "decline", "x"]);
        m3Answers(box, deepOn("m3", 4, [openTask("T2", "x")], ["T2"]));
        expect(await pass(box, T0)).toBeNull();
        expect(inboxSends(box)).toEqual([]);

        box.ok(["lead", "decline", "x", "--clear"]);
        expect(await pass(box, "2026-11-10T09:30:00.000Z")).toBe("queue: asked m2 for work (m1 0, m2 6; delivered)");
        expect(inboxSends(box)[0]).toContain("host2");
    });

    test("passes over a deeper queue with nothing this machine can take for one that has some", async () => {
        const box = fleet(deepOn("m2", 6, [openTask("T7", "y")], ["T7"]));
        withProject(box, "x");
        m3Answers(box, deepOn("m3", 4, [openTask("T2", "x"), openTask("T3", "x")], ["T2", "T3"]));
        expect(await pass(box, T0)).toBe("queue: asked m3 for work (m1 0, m3 4; delivered)");
    });
});
