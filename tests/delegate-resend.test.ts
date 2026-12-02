// `delegate` against a target that stops answering (T2126): it returns within seconds with the item queued, a run
// killed mid-send leaves nothing locked, and running it again sends the copy already queued instead of another.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { brief, inbox, pair, tasks } from "./delegate-fixture.ts";
import { stallMs } from "./stall.ts";

// Each test runs real `bin/toli` processes against a stub ssh, and the stall tests wait out talk's ssh budget: one bun
// start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

describe("delegate to a target that stops answering", () => {
    test("delegating again after a run that died while sending reuses its copy, sends it, and leaves no second", () => {
        const { m1, m2, down, up } = pair();
        down();
        m1.ok(["delegate", "m2", "later", "--brief", brief(m1)]);
        const outbox = join(m1.root, "state", "outbox");
        const [first = ""] = readdirSync(outbox);
        const dead = Bun.spawnSync(["true"]).pid;
        renameSync(join(outbox, first), join(outbox, `${first}.sending-${dead}`));
        up();
        expect(m1.ok(["delegate", "m2", "later", "--brief", brief(m1)])).toBe(
            "delegated to m2/T1: m2's lead dispatches it",
        );
        expect(readdirSync(outbox)).toEqual([]);
        expect(tasks(m2).map((task) => task.id)).toEqual(["T1"]);
        expect(tasks(m2)[0]?.delegatedBy?.id).toBe(first.replace(/^delegation-|\.json$/g, ""));
    });

    test("delegating again while a live run sends the first copy sends nothing more", () => {
        const { m1, m2, down, up } = pair();
        down();
        m1.ok(["delegate", "m2", "later", "--brief", brief(m1)]);
        const outbox = join(m1.root, "state", "outbox");
        const [first = ""] = readdirSync(outbox);
        renameSync(join(outbox, first), join(outbox, `${first}.sending-${process.pid}`));
        up();
        expect(m1.ok(["delegate", "m2", "later", "--brief", brief(m1)])).toContain("already queued for m2");
        expect(readdirSync(outbox)).toEqual([`${first}.sending-${process.pid}`]);
        expect(existsSync(join(m2.root, "data", "backlog.json"))).toBe(false);
    });

    test("a queued copy that lands after an earlier copy tells the delegator no second task was made", () => {
        const { m1, m2, down, up } = pair();
        down();
        expect(m1.ok(["delegate", "m2", "later", "--brief", brief(m1)])).toContain("queued for m2 (");
        const outbox = join(m1.root, "state", "outbox");
        const [queued = ""] = readdirSync(outbox);
        const { body } = JSON.parse(readFileSync(join(outbox, queued), "utf8")) as { body: string };
        // The same work reached m2 another way first (a rerun's copy under a new id).
        const rerun = JSON.stringify({ ...(JSON.parse(body) as object), id: "m1-rerun" });
        expect(m2.ok(["delegation", "receive"], { stdin: rerun })).toBe("delegation-accepted m2/T1 created");
        up();
        m1.ok(["job", "tick"]);
        expect(readdirSync(outbox)).toHaveLength(0);
        expect(tasks(m2).map((task) => task.id)).toEqual(["T1"]);
        const landed = inbox(m1).filter((item) => item.title.startsWith("delegated"));
        expect(landed.map((item) => item.title)).toEqual(["delegated m2/T1: later"]);
        expect(readFileSync(landed[0]?.path ?? "", "utf8")).toContain(
            "The delegation queued for m2 was already there as m2/T1 (an earlier copy landed first); no second task was made.",
        );
    });

    test("a target whose ssh connects and never answers gets the delegation queued as fast as talk", () => {
        const { m1, m2 } = pair();
        m1.stub("ssh", "exec sleep 300");
        // The same delegation to a target whose ssh is refused at once: the stall-free twin the run is timed against.
        const twin = pair();
        twin.down();
        const { ms, result: run } = stallMs(
            () => expect(twin.m1.ok(["delegate", "m2", "later", "--brief", brief(twin.m1)])).toContain("queued"),
            () => m1.toli(["delegate", "m2", "later", "--brief", brief(m1)]),
        );
        // Within talk's ssh budget (10 s) beyond the twin (bun's start and the command's own work): the verify-only
        // check got no answer within its 5 s, so no send waits.
        expect(ms).toBeLessThan(10_000);
        expect(run.code).toBe(0);
        expect(run.stdout).toStartWith("queued for m2 (");
        expect(run.stdout).toContain("no answer from host2 within 5s");
        expect(readdirSync(join(m1.root, "state", "outbox")).filter((file) => file.endsWith(".json"))).toHaveLength(1);
        expect(existsSync(join(m2.root, "data", "backlog.json"))).toBe(false);
    });
});

describe("delegations sent at the same moment (T4054)", () => {
    const AT = "2026-11-29T21:03:53.932Z";

    test("two delegations started in the same millisecond each queue their own copy and land as their own task", () => {
        const { m1, m2, down, up } = pair();
        down();
        for (const title of ["first work", "second work"])
            expect(m1.ok(["delegate", "m2", title, "--brief", brief(m1)], { now: AT })).toContain("queued for m2 (");
        const outbox = join(m1.root, "state", "outbox");
        expect(readdirSync(outbox).filter((file) => file.endsWith(".json"))).toHaveLength(2);
        up();
        m1.ok(["job", "tick"]);
        expect(tasks(m2).map((task) => [task.id, task.title])).toEqual([
            ["T1", "first work"],
            ["T2", "second work"],
        ]);
        const landed = inbox(m1)
            .map((item) => item.title)
            .filter((title) => title.startsWith("delegated"));
        expect(landed.sort()).toEqual(["delegated m2/T1: first work", "delegated m2/T2: second work"]);
    });

    test("a receiver given other work under an id it already holds creates a task for it, never the old receipt", () => {
        const { m2 } = pair();
        const delegation = (title: string) =>
            JSON.stringify({
                id: "m1-2026-11-29T21-03-53-932Z",
                from: "m1",
                title,
                brief: `TOLI_BRIEF v1\n# ${title}\n`,
            });
        expect(m2.ok(["delegation", "receive"], { stdin: delegation("second work") })).toBe(
            "delegation-accepted m2/T1 created",
        );
        expect(m2.ok(["delegation", "receive"], { stdin: delegation("first work") })).toBe(
            "delegation-accepted m2/T2 created",
        );
        // The same delegation again (a retry) is still the task it made.
        expect(m2.ok(["delegation", "receive"], { stdin: delegation("second work") })).toBe(
            "delegation-accepted m2/T1 existing",
        );
    });
});
