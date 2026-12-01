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

/** The `Q<n> T<n>` pairs a printed table shows, in row order. */
function shown(table: string): string[] {
    return [...table.matchAll(/^\| (Q\d+) \| (T\d+) /gm)].map((match) => `${match[1]} ${match[2]}`);
}

describe("toli needs --table", () => {
    test("five numbered rows per batch, numbers continuing across batches, with the total and reply line", () => {
        const box = sevenHolds();
        expect(box.ok(["needs", "--table"], { now: NOW }).split("\n")).toEqual([
            "7 questions waiting, batch 1 of 2",
            ...TABLE_HEAD,
            "| Q1 | T2 | a2? (1) postgres; (2) sqlite | alpha | blocks release; held 1d | none |",
            "| Q2 | T3 | Keep the cache (it said 'ok.' once)? (1) postgres; (2) sqlite | beta | held 15d | none |",
            "| Q3 | T1 | Split a\\|b? (1) postgres; (2) sqlite | alpha | held 10d | none |",
            "| Q4 | T5 | a3? (1) postgres; (2) sqlite | alpha | held 8d | none |",
            "| Q5 | T4 | b2? (1) postgres; (2) sqlite | beta | held 5d | sqlite (2) |",
            'Reply "Q1: yes, Q3: 2" (option numbers or own words); say "next batch" for more.',
        ]);
        expect(box.ok(["needs", "--table", "--batch", "2"], { now: NOW }).split("\n")).toEqual([
            "7 questions waiting, batch 2 of 2",
            ...TABLE_HEAD,
            "| Q6 | T6 | b3? (1) postgres; (2) sqlite | beta | held 4d | none |",
            "| Q7 | T7 | a4? (1) postgres; (2) sqlite | alpha | held 3d | none |",
            'Reply "Q6: yes, Q7: 2" (option numbers or own words).',
        ]);
        const small = box.ok(["needs", "--table", "--size", "3", "--batch", "3"], { now: NOW }).split("\n");
        expect(small[0]).toBe("7 questions waiting, batch 3 of 3");
        expect(small.slice(3)).toEqual([
            "| Q7 | T7 | a4? (1) postgres; (2) sqlite | alpha | held 3d | none |",
            'Reply "Q7: yes" (option numbers or own words).',
        ]);
        expect(box.toli(["needs", "--table", "--batch", "4", "--size", "3"]).stderr).toContain(
            "batch 4 does not exist: 7 questions make 3 of 3",
        );
    });

    test("an open question keeps its number: answers never renumber the rest, new holds get new numbers", () => {
        const box = sevenHolds();
        box.ok(["needs", "--table"], { now: NOW });
        box.ok(["task", "answer", "Q3", "2"], { now: "2026-03-20T11:00:00Z" });
        expect(task(box, "T1")).toMatchObject({ status: "queued", notes: ["Q: Split a|b?\nA: 2 (= sqlite)"] });
        expect(task(box, "T3").status).toBe("held");

        // T1 is answered: the six left keep their numbers, so batch 1 skips Q3 and batch 2 is Q7 alone (T7).
        const first = box.ok(["needs", "--table"], { now: NOW });
        expect(first.split("\n")[0]).toBe("6 questions waiting, batch 1 of 2");
        expect(shown(first)).toEqual(["Q1 T2", "Q2 T3", "Q4 T5", "Q5 T4", "Q6 T6"]);
        expect(first).toContain('Reply "Q1: yes, Q4: 2"');
        expect(shown(box.ok(["needs", "--table", "--batch", "2"], { now: NOW }))).toEqual(["Q7 T7"]);

        box.ok(["task", "answer", "q7", "postgres"], { now: NOW });
        expect(task(box, "T7")).toMatchObject({ status: "queued" });
        box.ok(["task", "answer", "Q4", "1"], { now: NOW });
        expect(task(box, "T5")).toMatchObject({ status: "queued" });
        expect(task(box, "T6").status).toBe("held");

        // A new hold takes the next number, never a retired one.
        box.ok(["task", "add", "alpha", "a5"]);
        box.ok(["task", "hold", "T8", "--question", "a5?", ...DB_OPTIONS], { now: NOW });
        const after = shown(box.ok(["needs", "--table"], { now: NOW }));
        expect(after).toEqual(["Q1 T2", "Q2 T3", "Q5 T4", "Q6 T6", "Q8 T8"]);
    });

    test("a number whose question was answered or closed is refused, naming that task, and answers nothing", () => {
        const box = sevenHolds();
        const none = box.toli(["task", "answer", "Q1", "yes"], { now: NOW });
        expect(none.code).not.toBe(0);
        expect(none.stderr).toContain("Q1 is not a Needs-you question number here");

        box.ok(["needs", "--table"], { now: NOW });
        box.ok(["task", "answer", "Q3", "2"], { now: NOW });
        const again = box.toli(["task", "answer", "Q3", "1"], { now: NOW });
        expect(again.code).not.toBe(0);
        expect(again.stderr).toContain("Q3 was T1's question, which is no longer waiting (T1 is queued)");

        // Answered by task id, without printing the table again: Q1 still names T2 and is refused.
        box.ok(["task", "answer", "T2", "postgres"], { now: NOW });
        const byId = box.toli(["task", "answer", "Q1", "sqlite"], { now: NOW });
        expect(byId.code).not.toBe(0);
        expect(byId.stderr).toContain("Q1 was T2's question, which is no longer waiting (T2 is queued)");
        expect(task(box, "T3").status).toBe("held");

        // T2 held again asks a new question: it gets a new number, and the old one points there.
        box.ok(["task", "hold", "T2", "--question", "a2 again?", ...DB_OPTIONS], { now: NOW });
        expect(shown(box.ok(["needs", "--table", "--batch", "2"], { now: NOW }))).toEqual(["Q8 T2"]);
        expect(box.toli(["task", "answer", "Q1", "yes"], { now: NOW }).stderr).toContain(
            "Q1 was T2's earlier question, which is no longer waiting (T2 asks again as Q8)",
        );
        box.ok(["task", "answer", "Q8", "sqlite"], { now: NOW });
        expect(task(box, "T2").status).toBe("queued");
    });

    test("--renumber deliberately numbers the open questions from Q1 again", () => {
        const box = sevenHolds();
        box.ok(["needs", "--table"], { now: NOW });
        box.ok(["task", "answer", "Q1", "yes"], { now: NOW });
        box.ok(["task", "answer", "Q2", "yes"], { now: NOW });
        expect(shown(box.ok(["needs", "--table"], { now: NOW }))[0]).toBe("Q3 T1");
        const renumbered = shown(box.ok(["needs", "--table", "--renumber"], { now: NOW }));
        expect(renumbered).toEqual(["Q1 T1", "Q2 T5", "Q3 T4", "Q4 T6", "Q5 T7"]);
        box.ok(["task", "answer", "Q1", "1"], { now: NOW });
        expect(task(box, "T1").status).toBe("queued");
        expect(box.toli(["needs", "--renumber"]).stderr).toContain("--batch, --size and --renumber go with --table");
    });
});
