import { describe, expect, test } from "bun:test";
import type { Sandbox } from "./helpers.ts";
import { DB_OPTIONS, NOW, task, twoProjects } from "./needs-fixture.ts";

/** Seven holds across two projects; queue order is T2 (blocks), then oldest: T3, T1, T5, T4, T6, T7. */
function sevenHolds(): Sandbox {
    const box = twoProjects();
    const holds: [string, string, string, string[]][] = [
        ["alpha", "a1", "2026-03-10T10:00:00Z", ["--question", "Split a|b?"]],
        ["alpha", "a2", "2026-03-19T10:00:00Z", ["--question", "a2?", "--blocks", "release"]],
        [
            "beta",
            "b1",
            "2026-03-05T10:00:00Z",
            ["--question", "Keep the cache (it said 'ok.' once)? It costs 2 GB.\nMore."],
        ],
        ["beta", "b2", "2026-03-15T10:00:00Z", ["--question", "b2?", "--recommend", "2"]],
        ["alpha", "a3", "2026-03-12T10:00:00Z", ["--question", "a3?"]],
        ["beta", "b3", "2026-03-16T10:00:00Z", ["--question", "b3?"]],
        ["alpha", "a4", "2026-03-17T10:00:00Z", ["--question", "a4?"]],
    ];
    holds.forEach(([project, title, at, flags], index) => {
        box.ok(["task", "add", project, title]);
        box.ok(["task", "hold", `T${index + 1}`, ...flags, ...DB_OPTIONS], { now: at });
    });
    return box;
}

const TABLE_HEAD = ["| Q# | Ask | Question | Project | Context | My pick |", "|---|---|---|---|---|---|"];

describe("toli needs --table", () => {
    test("five numbered rows per batch, numbers continuing across batches, with the reply line", () => {
        const box = sevenHolds();
        expect(box.ok(["needs", "--table"], { now: NOW }).split("\n")).toEqual([
            ...TABLE_HEAD,
            "| Q1 | T2 | a2? (1) postgres; (2) sqlite | alpha | blocks release; held 1d | none |",
            "| Q2 | T3 | Keep the cache (it said 'ok.' once)? (1) postgres; (2) sqlite | beta | held 15d | none |",
            "| Q3 | T1 | Split a\\|b? (1) postgres; (2) sqlite | alpha | held 10d | none |",
            "| Q4 | T5 | a3? (1) postgres; (2) sqlite | alpha | held 8d | none |",
            "| Q5 | T4 | b2? (1) postgres; (2) sqlite | beta | held 5d | sqlite (2) |",
            'Reply "Q1: yes, Q3: 2" (option numbers or own words). Batch 1 of 2; say "next batch" for more.',
        ]);
        expect(box.ok(["needs", "--table", "--batch", "2"], { now: NOW }).split("\n")).toEqual([
            ...TABLE_HEAD,
            "| Q6 | T6 | b3? (1) postgres; (2) sqlite | beta | held 4d | none |",
            "| Q7 | T7 | a4? (1) postgres; (2) sqlite | alpha | held 3d | none |",
            'Reply "Q6: yes, Q7: 2" (option numbers or own words). Batch 2 of 2.',
        ]);
        const small = box.ok(["needs", "--table", "--size", "3", "--batch", "3"], { now: NOW }).split("\n");
        expect(small.slice(2)).toEqual([
            "| Q7 | T7 | a4? (1) postgres; (2) sqlite | alpha | held 3d | none |",
            'Reply "Q7: yes" (option numbers or own words). Batch 3 of 3.',
        ]);
        expect(box.toli(["needs", "--table", "--batch", "4", "--size", "3"]).stderr).toContain(
            "batch 4 does not exist: 7 questions make 3 of 3",
        );
    });

    test("task answer Q<n> answers the task that row of the last table showed", () => {
        const box = sevenHolds();
        box.ok(["needs", "--table"], { now: NOW });
        box.ok(["task", "answer", "Q3", "2"], { now: "2026-03-20T11:00:00Z" });
        expect(task(box, "T1")).toMatchObject({ status: "queued", notes: ["Q: Split a|b?\nA: 2 (= sqlite)"] });
        expect(task(box, "T3").status).toBe("held");

        // T1 is answered, so a new table renumbers: six questions, and batch 2 is Q6 alone (T7).
        box.ok(["needs", "--table", "--batch", "2"], { now: NOW });
        box.ok(["task", "answer", "q6", "postgres"], { now: NOW });
        expect(task(box, "T7")).toMatchObject({ status: "queued" });
        expect(task(box, "T6").status).toBe("held");
        const missing = box.toli(["task", "answer", "Q3", "1"], { now: NOW });
        expect(missing.code).not.toBe(0);
        expect(missing.stderr).toContain("Q3 is not in the last needs table (batch 2: Q6)");
        expect(task(box, "T5").status).toBe("held");
    });

    test("a table over 24 hours old, or none at all, is refused and answers nothing", () => {
        const box = sevenHolds();
        const none = box.toli(["task", "answer", "Q1", "yes"], { now: NOW });
        expect(none.code).not.toBe(0);
        expect(none.stderr).toContain("Q1: no needs table was printed here");

        box.ok(["needs", "--table"], { now: NOW });
        const stale = box.toli(["task", "answer", "Q1", "yes"], { now: "2026-03-21T11:00:00Z" });
        expect(stale.code).not.toBe(0);
        expect(stale.stderr).toContain("Q1: the needs table was printed 25h ago (over 24h), so its numbers are stale");
        expect(task(box, "T2").status).toBe("held");
        box.ok(["task", "answer", "Q1", "yes"], { now: "2026-03-21T09:00:00Z" });
        expect(task(box, "T2").status).toBe("queued");
    });
});
