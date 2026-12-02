// `delegate` to a target that does not take the delegation now (T4596): it reports the copy as queued, never as a
// failure, and the same work is not sent to a second machine while that copy waits for its first.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { brief, outboxFiles, tasks, trio } from "./delegate-fixture.ts";
import { withProject } from "./helpers.ts";

// Each test runs several real `bin/toli` processes against a stub ssh: one bun start under load can use up Bun's 5 s.
setDefaultTimeout(60_000);

describe("delegate to a target that does not take it now", () => {
    test("a queued delegation is reported as queued, with no failure, and the tick delivers it", () => {
        const { m1, m2, down, up } = trio();
        down();
        const run = m1.toli(["delegate", "m2", "later", "--brief", brief(m1)]);
        expect(run.code).toBe(0);
        expect(run.stderr).toBe("");
        expect(run.stdout).toMatch(/^queued for m2 \(m1-\S+\), not delivered yet: ssh host2 exited 255: /);
        expect(run.stdout).toContain("its task id arrives here as a wake once it lands; do not delegate it again");
        up();
        m1.ok(["job", "tick"]);
        expect(tasks(m2).map((task) => task.title)).toEqual(["later"]);
    });

    test("the same work for the same --for task is refused for a second machine while the first copy is queued", () => {
        const { m1, m2, m3, down, up } = trio();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        down();
        const work = ["the work", "--brief", brief(m1), "--project", "app", "--for", "T1"];
        expect(m1.ok(["delegate", "m2", ...work])).toContain("queued for m2");
        const queued = outboxFiles(m1);
        expect(queued).toHaveLength(1);

        const again = m1.toli(["delegate", "m3", ...work]);
        expect(again.code).toBe(1);
        expect(again.stderr).toContain(
            `not sent: T1's delegation is already queued for m2 (${(queued[0] ?? "").replace(/^delegation-|\.json$/g, "")}), not delivered yet`,
        );
        expect(again.stderr).toContain("--force sends it to m3 as well");
        expect(outboxFiles(m1)).toEqual(queued);
        expect(tasks(m3)).toEqual([]);

        // --force sends it anyway; the queued copy still goes to m2.
        expect(m1.ok(["delegate", "m3", ...work, "--force"])).toContain("delegated to m3/T1 (for T1)");
        up();
        m1.ok(["job", "tick"]);
        expect(tasks(m2).map((task) => task.title)).toEqual(["the work"]);
    });

    test("other work for the same --for task goes to a second machine with a warning naming the queued copy", () => {
        const { m1, m3, down } = trio();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        down();
        m1.ok(["delegate", "m2", "first slice", "--brief", brief(m1), "--project", "app", "--for", "T1"]);
        const split = m1.toli([
            "delegate",
            "m3",
            "second slice",
            "--brief",
            brief(m1),
            "--project",
            "app",
            "--for",
            "T1",
        ]);
        expect(split.code).toBe(0);
        expect(split.stderr).toContain("T1 also has a delegation queued for m2 (");
        expect(split.stdout).toContain("delegated to m3/T1 (for T1)");
        expect(tasks(m3).map((task) => task.title)).toEqual(["second slice"]);
    });
});
