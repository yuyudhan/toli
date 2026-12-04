// heldBy (src/fleet/landing-handoff.ts): a held task's text naming a branch holds only that project's branch; its sha
// and task-id matches hold work in any project.
import { describe, expect, test } from "bun:test";
import type { LandingItem } from "../src/fleet/landing.ts";
import { heldBy } from "../src/fleet/landing-handoff.ts";
import type { Task } from "../src/records/backlog.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";

function held(project: string, note: string): Task {
    return {
        id: "T9",
        project,
        title: "Hold the release",
        status: "held",
        notes: [note],
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
    } as Task;
}

function branch(project: string): LandingItem {
    return {
        project,
        source: "branch",
        ref: "staging",
        key: `${project}|staging`,
        sha: SHA,
        task: null,
    } as LandingItem;
}

describe("heldBy across projects", () => {
    test("a branch word names only the held task's own project's branch", () => {
        const lists = () => [held("alpha", "wait for staging to settle")];
        expect(heldBy(lists, ["m1"], branch("alpha"))?.id).toBe("m1/T9");
        expect(heldBy(lists, ["m1"], branch("beta"))).toBeNull();
    });

    test("a sha names the work in any project", () => {
        const lists = () => [held("alpha", `hold ${SHA.slice(0, 9)}`)];
        expect(heldBy(lists, ["m1"], branch("beta"))?.id).toBe("m1/T9");
    });
});
