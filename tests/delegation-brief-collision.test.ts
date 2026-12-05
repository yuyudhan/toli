// T5264: task ids repeat over a machine's history, so a delegated task's id can already have a brief file from an old
// task; the delegation's brief must land beside it and be the one the task points at, never lose to it.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brief, pair, tasks, trio } from "./delegate-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

const STALE = "TOLI_BRIEF v1\n# stale brief of an old T1, 2026-11-17\n";

/** An old task's brief at `box`'s briefs/T1.md, where the next delegated task (T1) would save its own. */
function staleBrief(box: Sandbox): string {
    const dir = join(box.root, "data", "projects", "toli", "briefs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "T1.md");
    writeFileSync(file, STALE);
    return file;
}

describe("a delegated brief whose task id already has a brief file", () => {
    test("is saved beside it, the old file is kept, and the task points at the new brief", () => {
        const { m1, m2 } = pair();
        const stale = staleBrief(m2);
        m1.ok(["delegate", "m2", "do the no-op", "--brief", brief(m1)]);

        expect(readFileSync(stale, "utf8")).toBe(STALE);
        const [received] = tasks(m2);
        expect(received?.id).toBe("T1");
        const saved = readdirSync(join(m2.root, "data", "projects", "toli", "briefs")).filter(
            (file) => file !== "T1.md",
        );
        expect(saved).toHaveLength(1);
        expect(saved[0]).toStartWith(`T1-from-${received?.delegatedBy?.id}`);
        const path = `data/projects/toli/briefs/${saved[0]}`;
        expect(readFileSync(join(m2.root, path), "utf8")).toContain("# no-op");
        expect(m2.ok(["task", "show", "T1"])).toContain(`- brief: ${path}`);
        const wake = JSON.parse(m2.ok(["wake", "--json"])) as { items: { body: string }[] };
        expect(wake.items.map((item) => item.body).join("\n")).toContain(`${path}\n`);
    });

    test("forwarding the task on carries the brief it was received with, not the old file", () => {
        const { m1, m2, m3 } = trio();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        staleBrief(m2);
        m1.ok(["delegate", "m2", "the work", "--brief", brief(m1), "--for", "T1"]);
        m2.ok([
            "delegate",
            "m3",
            "forwarded work",
            "--brief",
            brief(m2, "TOLI_BRIEF v1\nAlso on staging.\n"),
            "--for",
            "T1",
        ]);

        const forwarded = readFileSync(join(m3.root, "data", "projects", "toli", "briefs", "T1.md"), "utf8");
        expect(forwarded).toContain("# no-op");
        expect(forwarded).not.toContain("stale brief");
    });
});
