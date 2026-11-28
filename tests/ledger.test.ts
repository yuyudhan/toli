// Release ledgers (docs/fleet.md "Release ledgers"): a ticket a release rail recorded as built, bundled, verified or
// released is never placed again, by `pick`, `delegate` or a work finder asking `ledger check`; a ticket no ledger
// holds still goes. The fleet's snapshots are fakes (the ssh stub of tests/fleet-fixture.ts) or real sandboxes
// (tests/delegate-fixture.ts); nothing goes over the network.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { type LedgerEntry, ledgeredOf, placingKeys } from "../src/fleet/placement.ts";
import { brief, pair, tasks, trio } from "./delegate-fixture.ts";
import { ENV, fleet, remoteSnapshot, resourcesQueue } from "./fleet-fixture.ts";
import { withProject } from "./helpers.ts";

// Each test runs real `bin/toli` processes against stub ssh or sandboxes: one bun start under load can use up Bun's
// 5 s default.
setDefaultTimeout(60_000);

const AT = "2026-11-27T10:00:00.000Z";

function entry(key: string, state: LedgerEntry["state"]): LedgerEntry {
    return { key, project: "app", state, release: "4.2", task: "m7/T623", at: AT };
}

/** m2's snapshot: a clone of x and an empty queue publishing `ledger`. */
function m2WithLedger(ledger: LedgerEntry[]): string {
    return remoteSnapshot("m2", {
        projects: ["x"],
        queue: { queued: 0, active: 0, held: 0, jawansRunning: 0, jawansQueued: 0, depth: 0, ledger },
    });
}

describe("ledger matching", () => {
    test("every key of the title, else the brief's first key; standards are not keys", () => {
        expect(placingKeys("ABC-123 and ABC-124: search", "ABC-9")).toEqual(["ABC-123", "ABC-124"]);
        expect(placingKeys("admin search", "Jira: ABC-123 (repeats ABC-12, UTF-8)")).toEqual(["ABC-123"]);
        expect(placingKeys("T384 search", "SHA-256 only")).toEqual([]);
    });

    test("a ledgered key is found on any machine; a longer, shorter or unledgered key is not", () => {
        const ledgers = [{ machine: "m1", ledger: [entry("ABC-123", "released")] }];
        expect(ledgeredOf(ledgers, ["ABC-124", "ABC-123"], false)).toEqual({
            machine: "m1",
            entry: entry("ABC-123", "released"),
        });
        expect(ledgeredOf(ledgers, ["ABC-1230", "ABC-12"], false)).toBeNull();
    });

    test("verify work still goes for a key only built or bundled, never for one verified or released", () => {
        for (const state of ["built", "bundled"] as const) {
            const ledgers = [{ machine: "m1", ledger: [entry("ABC-1", state)] }];
            expect(ledgeredOf(ledgers, ["ABC-1"], true)).toBeNull();
            expect(ledgeredOf(ledgers, ["ABC-1"], false)?.entry.state).toBe(state);
        }
        for (const state of ["verified", "released"] as const) {
            const ledgers = [{ machine: "m1", ledger: [entry("ABC-1", state)] }];
            expect(ledgeredOf(ledgers, ["ABC-1"], true)?.entry.state).toBe(state);
        }
    });
});

describe("ledger add, list and remove", () => {
    test("keys are recorded once each, published with the queue, moved on and removed", () => {
        const box = fleet(m2WithLedger([]));
        expect(box.ok(["ledger", "list"])).toBe("the release ledger is empty");
        expect("ledger" in resourcesQueue(box)).toBe(false);
        box.ok(["ledger", "add", "app", "abc-123", "ABC-124", "--state", "bundled", "--release", "4.2"]);
        box.ok(["ledger", "add", "app", "ABC-123", "--state", "released", "--release", "4.2", "--task", "T623"]);
        const listed = JSON.parse(box.ok(["ledger", "list", "--json"])) as LedgerEntry[];
        expect(listed.map((item) => [item.key, item.state, item.task])).toEqual([
            ["ABC-124", "bundled", undefined],
            ["ABC-123", "released", "T623"],
        ]);
        expect(resourcesQueue(box).ledger).toEqual(listed);
        expect(box.ok(["ledger", "remove", "ABC-124", "ABC-9"])).toBe("removed ABC-124\nnot in the ledger: ABC-9");
        const bad = box.toli(["ledger", "add", "app", "SHA-256", "--state", "built"]);
        expect(bad.code).toBe(1);
        expect(bad.stderr).toContain('"SHA-256" is not a ticket key');
        expect(box.toli(["ledger", "add", "app", "ABC-1", "--state", "shipped"]).stderr).toContain(
            "--state must be one of built, bundled, verified, released",
        );
    });
});

describe("a work finder's dedupe: ledger check and pick", () => {
    test("ledger check exits 2 naming the ledgered key, and 0 for keys no machine holds", () => {
        const box = fleet(m2WithLedger([entry("ABC-123", "released")]));
        const hit = box.toli(["ledger", "check", "ABC-123", "ABC-200"], { env: ENV });
        expect(hit.code).toBe(2);
        expect(hit.stdout.trim()).toBe(
            [
                "ledgered: ABC-123 is in m2's release ledger: released in 4.2 (m7/T623)",
                "not ledgered: ABC-200",
                // The fixture's m3 does not answer: a finder learns which ledgers it could not read.
                "not read (unreachable, their ledgers unknown): m3",
            ].join("\n"),
        );
        const free = box.toli(["ledger", "check", "ABC-200"], { env: ENV });
        expect(free.code).toBe(0);
        expect(free.stdout.trim().split("\n")[0]).toBe("not ledgered: ABC-200");
        const fleetList = JSON.parse(box.ok(["ledger", "list", "--fleet", "--json"], { env: ENV })) as {
            ledgers: { machine: string; ledger: LedgerEntry[] }[];
            unread: string[];
        };
        expect(fleetList.ledgers.map((item) => [item.machine, item.ledger.map((e) => e.key)])).toEqual([
            ["m2", ["ABC-123"]],
        ]);
        expect(fleetList.unread).toEqual(["m3"]);
    });

    test("pick places no ledgered key, on another machine or this one; an unledgered key and --force still go", () => {
        const box = fleet(m2WithLedger([entry("ABC-123", "released")]));
        withProject(box, "x");
        box.ok(["task", "add", "x", "work of this machine"]);
        const refused = box.toli(["pick", "--project", "x", "--title", "ABC-123 admin search"], { env: ENV });
        expect(refused.code).toBe(2);
        expect(refused.stdout.trim()).toBe(
            "not placed: ABC-123 is in m2's release ledger: released in 4.2 (m7/T623); --force picks a machine anyway",
        );
        expect(box.ok(["pick", "--project", "x", "--title", "ABC-200 other page"], { env: ENV })).toBe("m2");
        expect(box.ok(["pick", "--project", "x", "--title", "ABC-123 admin search", "--force"], { env: ENV })).toBe(
            "m2",
        );
        box.ok(["ledger", "add", "x", "ABC-200", "--state", "verified"]);
        expect(box.toli(["pick", "--project", "x", "--title", "ABC-200 other page"], { env: ENV }).stdout).toContain(
            "not placed: ABC-200 is in m1's release ledger: verified",
        );
    });
});

describe("delegate refuses a ledgered key", () => {
    test("a key in a third machine's ledger is refused; an unledgered one and --force are delivered", () => {
        const { m1, m2, m3 } = trio();
        m3.ok(["ledger", "add", "app", "ABC-123", "--state", "released", "--release", "4.2"]);
        const refused = m1.toli(["delegate", "m2", "ABC-123 admin search", "--brief", brief(m1)]);
        expect(refused.code).toBe(1);
        expect(refused.stderr.trim()).toBe(
            "toli: not sent: ABC-123 is in m3's release ledger: released in 4.2; --force sends it anyway",
        );
        expect(tasks(m2)).toEqual([]);
        expect(m1.ok(["delegate", "m2", "ABC-200 other page", "--brief", brief(m1)])).toContain("delegated to m2/T1");
        expect(m1.ok(["delegate", "m2", "ABC-123 admin search", "--brief", brief(m1), "--force"])).toContain(
            "delegated to m2/T2",
        );
    });

    test("this machine's own ledger counts, and verify work goes for a key only built", () => {
        const { m1, m2 } = pair();
        m1.ok(["ledger", "add", "app", "ABC-7", "--state", "built"]);
        const refused = m1.toli(["delegate", "m2", "ABC-7 build it again", "--brief", brief(m1)]);
        expect(refused.stderr.trim()).toBe(
            "toli: not sent: ABC-7 is in m1's release ledger: built; --force sends it anyway",
        );
        expect(m1.ok(["delegate", "m2", "Verify ABC-7", "--brief", brief(m1), "--verify"])).toContain(
            "delegated to m2/T1",
        );
        expect(tasks(m2)).toHaveLength(1);
    });
});
