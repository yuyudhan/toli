// The landing guard (src/fleet/landing-handoff.ts) stops chasing settled work: a delegated verify that came back is
// offered (a pass) or no longer named (gaps), local-only work handed to the rail is named once, not told, and work a
// held task names is named once as held and not acted on until the hold clears.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { alpha, check, commit, copyVerify, doneWork, inbox, landingFleet, offers } from "./landing-fixture.ts";

// Each test runs real `bin/toli fleet check` processes beside git repos and a stub ssh.
setDefaultTimeout(60_000);

describe("landing guard on settled work", () => {
    test("a delegated verify is named while open, and no more once it came back with gaps", () => {
        const box = landingFleet();
        const sha = doneWork(box, alpha(box));
        const sha9 = sha.slice(0, 9);
        check(box, 5);

        copyVerify(box, sha, "active", []);
        expect(check(box, 18).lines).toContain(
            `landing: alpha (no branch)@${sha9} owner m1/T1 verify delegated to m2 13 h ago, rail m1`,
        );

        copyVerify(box, sha, "done", [`verify GAPS (no branch)@${sha9}: a stale branch, do not land`]);
        const back = check(box, 19);
        expect(back.items).toMatchObject([{ sha, status: "verify-returned", to: "m2/T7" }]);
        expect(back.lines.filter((line) => line.includes(sha9))).toEqual([]);
        expect(back.actions).toEqual([]);
    });

    test("a delegated verify that came back with a pass is offered to the rail", () => {
        const box = landingFleet();
        const sha = doneWork(box, alpha(box));
        const sha9 = sha.slice(0, 9);
        check(box, 5);

        copyVerify(box, sha, "done", [`verified: (no branch)@${sha9} PASS: tests green`]);
        const passed = check(box, 7);
        expect(passed.actions).toEqual([`offer alpha (no branch)@${sha9} to m1`]);
        expect(offers(box)[0]).toContain(`verify PASS by m2/T7: verified: (no branch)@${sha9} PASS: tests green`);
    });

    test("local-only work handed to the rail is named once as with the rail, and its machine never told", () => {
        const box = landingFleet();
        const clone = alpha(box);
        box.ok(["project", "set", "alpha", "--rail", "m2"]);
        const tree = join(box.root, "trees", "wt");
        mkdirSync(join(box.root, "trees"));
        box.git(clone, ["worktree", "add", "-q", "-b", "wt-only", tree, "origin/main"]);
        const sha = commit(box, tree, "w.txt", "w\n", "Worktree work");
        const sha9 = sha.slice(0, 9);
        box.ok(["task", "add", "alpha", "land wt-only"]);
        box.ok(["task", "note", "T1", `wt-only ${sha9} bundled for the rail`]);
        box.ok(["delegate", "m2", "Land wt-only", "--brief", "-", "--for", "T1", "--force", "--rail-ok"], {
            stdin: "TOLI_BRIEF v1\nApply the bundle.\n",
        });

        const first = check(box, 5);
        expect(first.local).toMatchObject([{ branch: "wt-only", flagged: false, rail: { id: "m2/T7" } }]);
        const lines = first.lines.filter((line) => line.includes(sha9));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(
            new RegExp(`^landing: alpha wt-only@${sha9} owner m1 with rail m2 since \\d{4}-\\d{2}-\\d{2} \\(m2/T7\\)$`),
        );
        expect(inbox(box).filter((item) => item.includes("local-only in trees/wt"))).toEqual([]);

        expect(check(box, 6).lines.filter((line) => line.includes(sha9))).toEqual([]);
    });

    test("work a held task names is named once as held, not acted on, and chased again once the hold clears", () => {
        const box = landingFleet();
        const sha = doneWork(box, alpha(box));
        const sha9 = sha.slice(0, 9);
        box.ok(["task", "add", "alpha", "keep hidden work back"]);
        box.ok(["task", "note", "T2", `hidden work ${sha9} stays out of main until the API is live`]);
        box.ok([
            "task",
            "hold",
            "T2",
            "--question",
            "Land hidden work once the API is live?",
            "--option",
            "go => the rail lands it",
            "--option",
            "wait => it stays held",
        ]);

        const first = check(box, 5);
        expect(first.items).toMatchObject([{ sha, status: "held", to: "m1/T2" }]);
        expect(first.actions).toEqual([]);
        expect(first.lines.filter((line) => line.includes(sha9))).toEqual([
            `landing: alpha (no branch)@${sha9} owner m1/T1 held: Land hidden work once the API is live? (m1/T2), rail m1`,
        ]);
        const again = check(box, 30);
        expect(again.actions).toEqual([]);
        expect(again.lines.filter((line) => line.includes(sha9))).toEqual([]);

        box.ok(["task", "answer", "T2", "go"]);
        expect(check(box, 31).actions).toEqual([`verify alpha (no branch)@${sha9}: delegated to m2`]);
    });
});
