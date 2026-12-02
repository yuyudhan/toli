// `claim check` (docs/fleet.md "Is a ticket free?"): a work finder asks, per candidate key, whether any machine has an
// open task about it or holds it in its release ledger, before a fix starts. A machine that does not answer is read
// from the last snapshot seen from it, and the answer says so. The fleet's snapshots are fakes (the ssh stub of
// tests/fleet-fixture.ts); nothing goes over the network.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { ENV, fleet, m3Answers, remoteSnapshot } from "./fleet-fixture.ts";
import { withProject } from "./helpers.ts";

// Each test runs real `bin/toli` processes against stub ssh: one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

const COMMENTS = "not checked here: a claim in a ticket's own comments; read them before starting";

/** `machine`'s snapshot: a clone of x and an empty queue publishing `placement` (its open work, its ledger). */
function snapshot(machine: string, placement: Record<string, unknown>, at?: string): string {
    return remoteSnapshot(machine, {
        projects: ["x"],
        ...(at === undefined ? {} : { at }),
        queue: { queued: 0, active: 0, held: 0, jawansRunning: 0, jawansQueued: 0, depth: 0, ...placement },
    });
}

const LEDGERED = {
    ledger: [
        {
            key: "ABC-123",
            project: "x",
            state: "verified",
            release: "4.2",
            task: "m7/T623",
            at: "2026-11-27T10:00:00Z",
        },
    ],
};

describe("claim check", () => {
    test("a key in another machine's release ledger is taken, naming the rail, its state and the task", () => {
        const box = fleet(snapshot("m2", LEDGERED));
        const run = box.toli(["claim", "check", "abc-123"], { env: ENV });
        expect(run.code).toBe(2);
        expect(run.stdout.trim().split("\n")).toEqual([
            "taken: ABC-123 is in m2's release ledger: verified in 4.2 (m7/T623)",
            "not read (unreachable, never seen): m3",
            COMMENTS,
        ]);
        // Verify work still goes for a key only built or bundled; a verified one is taken for it too.
        expect(box.toli(["claim", "check", "ABC-123", "--verify"], { env: ENV }).code).toBe(2);
    });

    test("a key another machine's open task is about is taken, whichever of its title's keys it is", () => {
        const open = [
            { task: "T4", project: "x", status: "queued", shape: "ship", ticket: "ABC-300" },
            {
                task: "T5",
                project: "y",
                status: "held",
                shape: "scout",
                ticket: "ABC-400",
                keys: ["ABC-400", "ABC-401"],
            },
        ];
        const box = fleet(snapshot("m2", { openWork: open }));
        const run = box.toli(["claim", "check", "ABC-300", "ABC-401", "ABC-500"], { env: ENV });
        expect(run.code).toBe(2);
        expect(run.stdout.trim().split("\n").slice(0, 3)).toEqual([
            "taken: ABC-300 is open on m2: m2/T4 (queued ship)",
            "taken: ABC-401 is open on m2: m2/T5 (held scout)",
            "free: ABC-500",
        ]);
    });

    test("this machine's open tasks count too, except the task asking", () => {
        const box = fleet(snapshot("m2", {}));
        withProject(box, "x");
        const id = /T\d+/.exec(box.ok(["task", "add", "x", "ABC-600 and ABC-601: fix the footer"]))?.[0] ?? "";
        expect(id).not.toBe("");
        const run = box.toli(["claim", "check", "ABC-601"], { env: ENV });
        expect(run.code).toBe(2);
        expect(run.stdout.trim().split("\n")[0]).toBe(`taken: ABC-601 is open on m1: m1/${id} (queued ship)`);
        expect(box.toli(["claim", "check", "ABC-601", "--task", id], { env: ENV }).code).toBe(0);
        expect(box.toli(["claim", "check", "ABC-601"], { env: { ...ENV, TOLI_TASK: id } }).code).toBe(0);
    });

    test("a key nothing holds is free, exit 0, and the answer still says what it could not see", () => {
        const box = fleet(snapshot("m2", LEDGERED));
        const run = box.toli(["claim", "check", "XYZ-9"], { env: ENV });
        expect(run.code).toBe(0);
        expect(run.stdout.trim().split("\n")).toEqual([
            "free: XYZ-9",
            "not read (unreachable, never seen): m3",
            COMMENTS,
        ]);
        const json = JSON.parse(box.ok(["claim", "check", "XYZ-9", "--json"], { env: ENV })) as {
            claims: { key: string; free: boolean; holders: unknown[] }[];
            unread: string[];
        };
        expect(json.claims).toEqual([{ key: "XYZ-9", free: true, holders: [] }]);
        expect(json.unread).toEqual(["m3"]);
        expect(box.toli(["claim", "check", "SHA-256"], { env: ENV }).code).not.toBe(0);
    });

    test("an unreachable machine is read from its last snapshot, and the answer says it is cached", () => {
        const seenAt = "2026-11-30T08:00:00.000Z";
        const box = fleet(snapshot("m2", {}));
        m3Answers(
            box,
            snapshot(
                "m3",
                {
                    ledger: [{ key: "ABC-700", project: "x", state: "built", task: "m3/T8", at: seenAt }],
                    openWork: [{ task: "T9", project: "x", status: "active", shape: "ship", ticket: "ABC-800" }],
                },
                seenAt,
            ),
        );
        expect(box.toli(["claim", "check", "ABC-900"], { env: ENV, now: "2026-12-01T00:00:00.000Z" }).code).toBe(0);
        rmSync(join(box.root, ".m3.json"));

        const run = box.toli(["claim", "check", "ABC-700", "ABC-800", "ABC-900"], {
            env: ENV,
            now: "2026-12-01T00:01:00.000Z",
        });
        expect(run.code).toBe(2);
        expect(run.stdout.trim().split("\n")).toEqual([
            `taken: ABC-700 is in m3's release ledger: built (m3/T8) [cached: m3 last seen ${seenAt}]`,
            `taken: ABC-800 is open on m3: m3/T9 (active ship) [cached: m3 last seen ${seenAt}]`,
            "free: ABC-900",
            `cached: m3 is unreachable; read its last snapshot from ${seenAt}`,
            COMMENTS,
        ]);
    });
});
