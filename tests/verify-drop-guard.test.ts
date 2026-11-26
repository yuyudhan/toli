import { describe, expect, test } from "bun:test";
import { brief, delegated, parent } from "./delegate-fixture.ts";

// A delegated copy's report (a drop above all) never changes a done or dropped --for task, and a --verify copy of
// work already closed never reopens it (docs/sardars.md "Handing work back").

describe("a --verify copy of closed work", () => {
    test("a done --for task stays done when the verify copy is delegated, then dropped by its delegate", () => {
        const { m1, m2 } = delegated();
        m2.ok(["task", "done", "T1", "--commit", "abc123"]);
        expect(parent(m1)).toMatchObject({ status: "done", commit: "abc123" });
        m1.ok(["delegate", "m2", "verify it", "--brief", brief(m1), "--for", "T1", "--verify"]);
        expect(parent(m1).status).toBe("done");
        expect(parent(m1).notes).toContain("not reopened (T1 is done): m2/T2 is a copy, its report only notes");
        m2.ok(["task", "drop", "T2", "--reason", "stale copy"]);
        const after = parent(m1);
        expect(after).toMatchObject({ status: "done", commit: "abc123" });
        expect(after.notes).toContain("m2/T2 is dropped");
    });

    test.each(["done", "dropped"] as const)(
        "a %s --for task stays %s through a verify copy's done and drop",
        (status) => {
            const { m1, m2 } = delegated();
            if (status === "done") m2.ok(["task", "done", "T1", "--commit", "c1"]);
            else m2.ok(["task", "drop", "T1"]);
            expect(parent(m1).status).toBe(status);
            m1.ok(["delegate", "m2", "verify it", "--brief", brief(m1), "--for", "T1", "--verify"]);
            m1.ok(["delegate", "m2", "verify again", "--brief", brief(m1), "--for", "T1", "--verify"]);
            m2.ok(["task", "done", "T2", "--commit", "c2"]);
            m2.ok(["task", "drop", "T3"]);
            expect(parent(m1).status).toBe(status);
            expect(parent(m1).commit).toBe(status === "done" ? "c1" : undefined);
        },
    );
});

describe("a closed --for task and a delegate's late report", () => {
    test("an active --for task still settles from its delegate's drop", () => {
        const { m1, m2 } = delegated();
        m2.ok(["task", "drop", "T1"]);
        expect(parent(m1).status).toBe("dropped");
    });

    test("a plain copy dropped after its --for task was done by hand leaves it done", () => {
        const { m1, m2 } = delegated();
        m1.ok(["task", "done", "T1", "--commit", "own"]);
        m2.ok(["task", "drop", "T1"]);
        expect(parent(m1)).toMatchObject({ status: "done", commit: "own" });
    });

    test("a done report on a dropped --for task, and a second done, change nothing", () => {
        const { m1, m2 } = delegated();
        m1.ok(["task", "drop", "T1"]);
        m2.ok(["task", "done", "T1", "--commit", "late"]);
        expect(parent(m1)).toMatchObject({ status: "dropped" });
        expect(parent(m1).commit).toBeUndefined();
        const done = delegated();
        done.m2.ok(["task", "done", "T1", "--commit", "first"]);
        done.m2.ok(["task", "done", "T1", "--commit", "second"]);
        expect(parent(done.m1)).toMatchObject({ status: "done", commit: "first" });
    });
});
