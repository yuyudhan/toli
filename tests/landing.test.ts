// The landing guard in `bin/toli fleet check` (src/fleet/landing.ts): work pushed, done, bundled or left in a clone
// that is not in its project's integration branch is offered, verified, PR-asked or told once per tip, and named.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENV } from "./fleet-fixture.ts";
import { withProject } from "./helpers.ts";
import { alpha, check, commit, doneWork, inbox, landingFleet, later, offers, pushBranch } from "./landing-fixture.ts";

// Each test runs real `bin/toli fleet check` processes beside git repos and a stub ssh: one bun start under load can
// use up Bun's 5 s default.
setDefaultTimeout(60_000);

describe("landing guard", () => {
    test("a verified pushed branch not in main is offered to the rail once per tip, and again when the tip moves", () => {
        const box = landingFleet();
        const clone = alpha(box);
        const tip = pushBranch(box, clone, "toli/m2/T5-feature", [["a.txt", "a\n", "Add a"]]);
        box.ok(["task", "add", "alpha", "verify feature"]);
        box.ok(["task", "done", "T1", "--note", `verified: toli/m2/T5-feature@${tip.slice(0, 9)} PASS: tests green`]);

        const first = check(box, 5);
        const item = first.items.find((entry) => entry.ref === "toli/m2/T5-feature");
        expect(item).toMatchObject({ sha: tip, status: "offered", to: "m1", owner: "m2" });
        expect(first.actions).toEqual([`offer alpha toli/m2/T5-feature@${tip.slice(0, 9)} to m1`]);
        expect(offers(box)).toHaveLength(1);
        expect(offers(box)[0]).toContain(`landing offer: alpha toli/m2/T5-feature ${tip} verify PASS by m1: verified:`);

        const again = check(box, 6);
        expect(again.actions).toEqual([]);
        expect(offers(box)).toHaveLength(1);

        box.git(clone, ["checkout", "-q", "-B", "toli/m2/T5-feature", "origin/toli/m2/T5-feature"]);
        const moved = commit(box, clone, "b.txt", "b\n", "Add b");
        box.git(clone, ["push", "-q", "origin", "toli/m2/T5-feature"]);
        box.git(clone, ["checkout", "-q", "main"]);
        box.git(clone, ["branch", "-q", "-D", "toli/m2/T5-feature"]);
        box.ok(["task", "add", "alpha", "verify feature again"]);
        box.ok(["task", "done", "T2", "--note", `verified: toli/m2/T5-feature@${moved.slice(0, 9)} PASS: green again`]);
        const third = check(box, 7);
        expect(third.actions).toEqual([`offer alpha toli/m2/T5-feature@${moved.slice(0, 9)} to m1`]);
        expect(offers(box)).toHaveLength(2);

        // Still not in main 12 hours after the offer: named by name every run.
        const stuck = check(box, 20);
        expect(stuck.lines).toContain(
            `landing: alpha toli/m2/T5-feature@${moved.slice(0, 9)} owner m2/T5 offered 13 h ago, rail m1`,
        );
    });

    test("a handback, drop or quote of 'verify PASS' text is no verify pass: only a done task's own verdict is", () => {
        const box = landingFleet();
        const clone = alpha(box);
        const tip = pushBranch(box, clone, "toli/m2/T5-feature", [["a.txt", "a\n", "Add a"]]);
        const at = `toli/m2/T5-feature@${tip.slice(0, 9)}`;
        // A verify handed back (dropped) with a reason that quotes the pass it is not.
        box.ok(["task", "add", "alpha", "verify FAML-92"]);
        box.ok(["task", "note", "T1", `handed back to m2: verify PASS of ${at} is m3's T9, not mine`]);
        box.ok(["task", "drop", "T1"]);
        // The delegator's copy of that handback on its own task, which is done.
        box.ok(["task", "add", "alpha", "verify FAML-93"]);
        box.ok(["task", "done", "T2", "--note", `m2/T7: handed back to m1: verify PASS of ${at} is not mine`]);
        // A done task's own note that only quotes the words.
        box.ok(["task", "add", "alpha", "read the handback"]);
        box.ok(["task", "done", "T3", "--note", `m2 sent 'verify PASS' text for ${at}: not a pass`]);

        const misread = check(box, 5, ["--dry-run"]);
        expect(misread.actions.filter((action) => action.includes("offer"))).toEqual([]);

        box.ok(["task", "add", "alpha", "verify feature"]);
        box.ok(["task", "done", "T4", "--note", `verified: ${at} PASS: tests green`]);
        const passed = check(box, 6, ["--dry-run"]);
        expect(passed.actions).toEqual([`would offer alpha ${at} to m1`]);
    });

    test("a branch squash-merged into main, or whose ticket main names, is not flagged", () => {
        const box = landingFleet();
        const clone = alpha(box);
        pushBranch(box, clone, "toli/m1/T6-squash", [
            ["s1.txt", "one\n", "Add squash part one"],
            ["s2.txt", "two\n", "Add squash part two"],
        ]);
        pushBranch(box, clone, "toli/m1/abc-12-ticket", [["t.txt", "ticket\n", "Work on the ticket"]]);
        writeFileSync(join(clone, "s1.txt"), "one\n");
        writeFileSync(join(clone, "s2.txt"), "two, edited in review\n");
        box.git(clone, ["add", "s1.txt", "s2.txt"]);
        box.git(clone, ["commit", "-q", "-m", "Squash (#4)\n\n* Add squash part one\n* Add squash part two"]);
        commit(box, clone, "other.txt", "other\n", "ABC-12: done another way");
        box.git(clone, ["push", "-q", "origin", "main"]);

        const report = check(box, 5);
        expect(report.items.map((item) => item.ref)).toEqual([]);
    });

    test("a done task whose commit is not in main gets a verify on another machine, then is named", () => {
        const box = landingFleet();
        const clone = alpha(box);
        const sha = doneWork(box, clone);

        const first = check(box, 5);
        expect(first.items).toMatchObject([
            { ref: "(no branch)", sha, status: "verify-delegated", to: "m2", task: "m1/T1" },
        ]);
        expect(readFileSync(join(box.root, ".ssh.log"), "utf8")).toContain("delegation receive");
        const brief = readdirSync(join(box.root, "data", "projects", "alpha", "briefs")).find((file) =>
            file.startsWith("landing-verify-"),
        );
        expect(brief).toBe(`landing-verify-no-branch-${sha.slice(0, 9)}.md`);

        const named = check(box, 18);
        expect(named.actions).toEqual([]);
        expect(named.lines).toContain(
            `landing: alpha (no branch)@${sha.slice(0, 9)} owner m1/T1 verify delegated to m2 13 h ago, rail m1`,
        );
    });

    test("a verify never goes to the project's rail: with no other machine, none goes", () => {
        const box = landingFleet();
        const clone = alpha(box);
        box.ok(["project", "set", "alpha", "--rail", "m2"]);
        const sha = doneWork(box, clone);

        const report = check(box, 5, ["--dry-run"]);
        expect(report.items).toMatchObject([{ ref: "(no branch)", sha, status: "no-verifier", task: "m1/T1" }]);
        expect(report.actions).toEqual([]);
    });

    test("a local branch that lives only in a worktree is named, and its machine told once", () => {
        const box = landingFleet();
        const clone = alpha(box);
        const tree = join(box.root, "trees", "wt");
        mkdirSync(join(box.root, "trees"));
        box.git(clone, ["worktree", "add", "-q", "-b", "wt-only", tree, "origin/main"]);
        const sha = commit(box, tree, "w.txt", "w\n", "Worktree work");
        writeFileSync(join(tree, "scratch.txt"), "not committed\n");

        const report = check(box, 5);
        expect(report.local).toMatchObject([{ branch: "wt-only", path: realpathSync(tree), flagged: true }]);
        expect(report.lines).toContain(
            `landing: alpha wt-only@${sha.slice(0, 9)} owner m1 local-only in trees/wt: 1 commit, oldest 5 h old, 1 uncommitted file`,
        );
        expect(inbox(box).filter((item) => item.includes("local-only in trees/wt"))).toHaveLength(1);
        check(box, 6);
        expect(inbox(box).filter((item) => item.includes("local-only in trees/wt"))).toHaveLength(1);
    });

    test("parked bundles and patches are open until a remote or main holds them", () => {
        const box = landingFleet();
        const clone = alpha(box);
        box.git(clone, ["checkout", "-q", "-b", "parked"]);
        commit(box, clone, "p.txt", "parked\n", "Parked work");
        const data = join(box.root, "data", "projects", "alpha");
        mkdirSync(join(data, "bundles"), { recursive: true });
        mkdirSync(join(data, "patches"), { recursive: true });
        box.git(clone, ["bundle", "create", join(data, "bundles", "open.bundle"), "parked"]);
        box.git(clone, ["bundle", "create", join(data, "bundles", "pushed.bundle"), "main"]);
        writeFileSync(
            join(data, "patches", "open.patch"),
            box.git(clone, ["format-patch", "-1", "--stdout", "parked"]),
        );
        box.git(clone, ["checkout", "-q", "main"]);
        box.git(clone, ["branch", "-q", "-D", "parked"]);
        commit(box, clone, "m.txt", "main\n", "Main work");
        box.git(clone, ["push", "-q", "origin", "main"]);
        writeFileSync(
            join(data, "patches", "landed.patch"),
            box.git(clone, ["format-patch", "-1", "--stdout", "main"]),
        );

        const report = check(box, 5);
        expect(report.files.map((file) => [file.path, file.kind])).toEqual([
            ["data/projects/alpha/bundles/open.bundle", "bundle"],
            ["data/projects/alpha/patches/open.patch", "patch"],
        ]);
        expect(report.lines).toContain(
            "landing: alpha patch data/projects/alpha/patches/open.patch on m1: neither reverse-applies to nor is matched by the integration branch",
        );
    });

    test("a machine that cannot be reached is named landing-blind with the work last known on it", () => {
        const box = landingFleet();
        alpha(box);
        const m2Work = {
            projects: [{ name: "alpha", branch: "main", rail: "m1", prOnly: false }],
            tasks: [],
            local: [
                {
                    project: "alpha",
                    path: "/srv/toli/projects/alpha",
                    branch: "m2-only",
                    tip: "abcdef1234567890abcdef1234567890abcdef12",
                    commits: 3,
                    oldestAt: later(-10),
                    dirty: 0,
                },
            ],
            dirty: [],
            files: [],
            branches: [],
            notes: [],
        };
        writeFileSync(
            join(box.root, ".m2-check.json"),
            JSON.stringify({ machine: "m2", stale: [], waiting: [], landing: m2Work }),
        );
        const seen = check(box, 1);
        expect(seen.blind.map((entry) => entry.machine)).toEqual(["m3"]);
        expect(seen.lines).toContain(
            "landing-blind: m3 (unreachable: ssh host3 exited 255: ssh: connect to host host3 port 22: Connection refused): no work known on it",
        );

        writeFileSync(join(box.root, ".m2.down"), "");
        const down = check(box, 2);
        const m2 = down.lines.find((line) => line.startsWith("landing-blind: m2 "));
        expect(m2).toContain(
            "last known 1 h ago: landing: alpha m2-only@abcdef123 owner m2 local-only in /srv/toli/projects/alpha: 3 commits",
        );
    });

    test("a PR-only project's branch gets a PR-needed line, never an offer", () => {
        const box = landingFleet();
        const clone = alpha(box, ["--pr-only", "yes"]);
        const tip = pushBranch(box, clone, "toli/m1/T9-pr", [["pr.txt", "pr\n", "PR work"]]);
        box.ok(["task", "add", "alpha", "verify pr"]);
        box.ok(["task", "done", "T1", "--note", `verified: toli/m1/T9-pr PASS: green`]);

        const report = check(box, 5);
        expect(report.items).toMatchObject([{ ref: "toli/m1/T9-pr", status: "pr-asked", to: "m1" }]);
        expect(offers(box)).toEqual([]);
        expect(
            inbox(box).some((item) =>
                item.includes(`landing: alpha toli/m1/T9-pr ${tip} has 1 commit not in main and no open PR`),
            ),
        ).toBe(true);
    });

    test("--dry-run reads only: no talk, delegation or record, and every action says would", () => {
        const box = landingFleet();
        const clone = alpha(box);
        const tip = pushBranch(box, clone, "toli/m2/T5-feature", [["a.txt", "a\n", "Add a"]]);
        box.ok(["task", "add", "alpha", "verify feature"]);
        box.ok(["task", "done", "T1", "--note", "verified: toli/m2/T5-feature PASS: tests green"]);

        const report = check(box, 5, ["--dry-run"]);
        expect(report.dryRun).toBe(true);
        expect(report.actions).toEqual([`would offer alpha toli/m2/T5-feature@${tip.slice(0, 9)} to m1`]);
        expect(inbox(box)).toEqual([]);
        expect(existsSync(join(box.root, "data", "landing.json"))).toBe(false);
        expect(box.toli(["fleet", "check", "--dry-run", "--wake"], { env: ENV }).code).toBe(1);
    });

    test("a pushed branch is chased by a glob (fix/*, wf/*) or by naming a task id, not by anything else", () => {
        const box = landingFleet();
        const clone = alpha(box);
        for (const branch of ["fix/hotfix", "wf/flow", "scratch/T14-x", "scratch/other"])
            pushBranch(box, clone, branch, [[`${branch.replaceAll("/", "-")}.txt`, "x\n", `Work on ${branch}`]]);
        const refs = check(box, 5).items.map((item) => item.ref);
        expect(refs.sort()).toEqual(["fix/hotfix", "scratch/T14-x", "wf/flow"]);
    });

    test("a branch's owner and task come from the push log when no task here or machine segment names them", () => {
        const box = landingFleet();
        const clone = alpha(box);
        const tip = pushBranch(box, clone, "fix/pushed", [["p.txt", "p\n", "Pushed for m2"]]);
        const record = { at: later(-1), machine: "m1", project: "alpha", branch: "fix/pushed" };
        writeFileSync(
            join(box.root, "data", "pushes.jsonl"),
            `${JSON.stringify({ ...record, old: null, new: tip, by: "m2", task: "T9", word: null })}\n`,
        );
        expect(check(box, 5).items).toMatchObject([{ ref: "fix/pushed", owner: "m2", task: "m2/T9" }]);
    });

    test("a worktree with only uncommitted files is named once they are older than localOnlyHours", () => {
        const box = landingFleet();
        const clone = alpha(box);
        const tree = join(box.root, "trees", "dirty");
        mkdirSync(join(box.root, "trees"));
        box.git(clone, ["worktree", "add", "-q", "--detach", tree, "origin/main"]);
        writeFileSync(join(tree, "scratch.txt"), "not committed\n");

        expect(check(box, 1).lines.filter((line) => line.includes("uncommitted"))).toEqual([]);
        const report = check(box, 5);
        expect(report.dirty).toMatchObject([{ machine: "m1", path: realpathSync(tree), files: 1, flagged: true }]);
        expect(report.lines).toContain(
            "landing: alpha uncommitted in trees/dirty owner m1: 1 file, last changed 5 h ago",
        );
    });

    test("project set records the integration branch, rail and PR-only mode, and project list shows them", () => {
        const box = landingFleet();
        withProject(box, "alpha");
        expect(box.toli(["project", "set", "alpha", "--rail", "m1"]).stderr).toContain("--integration-branch");
        box.ok(["project", "set", "alpha", "--integration-branch", "main", "--rail", "m1", "--pr-only", "yes"]);
        expect(box.ok(["project", "list"])).toContain("integration-branch=main\trail=m1\tpr-only=yes");
        const [listed] = JSON.parse(box.ok(["project", "list", "--json"])) as { landing: unknown }[];
        expect(listed?.landing).toEqual({ branch: "main", rail: "m1", prOnly: true });
        box.ok(["project", "set", "alpha", "--integration-branch", "none"]);
        expect(box.ok(["project", "list"])).not.toContain("integration-branch");
    });
});
