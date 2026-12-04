// A project's declared build check (T3299): `bin/toli project set <p> --check "<command>"` names it, `bin/toli project
// check <p>` runs it once per tree of the checkout's exact files (a sealed gate pass, src/forge/gate.ts), and
// `bin/toli commit`, `bin/toli push` and `bin/toli pr create` refuse to land, push or open a PR on files it never
// passed on. A project without one still commits, with a loud warning, and setup, doctor and digest list it.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSuggestion } from "../src/projects/project-check.ts";
import { projectChecks } from "../src/setup/machine-checks.ts";
import { commitFile, recipe, runs, setup } from "./gate-fixture.ts";
import { inProcess, type Sandbox } from "./helpers.ts";

// Each check runs a real detached gate runner and waits on it.
setDefaultTimeout(60_000);

const savedRoot = process.env.TOLI_ROOT;
afterEach(() => {
    if (savedRoot === undefined) delete process.env.TOLI_ROOT;
    else process.env.TOLI_ROOT = savedRoot;
});

/** `bin/toli project check app`: run app's declared check on its checkout's files. */
const CHECK = ["project", "check", "app"];

/** A check script outside the clone that counts its runs and fails while `<root>/broken` exists. */
function declareBuild(box: Sandbox): string {
    const flag = join(box.root, "broken");
    const command = recipe(box, "build", `if [ -e "${flag}" ]; then echo "build broken"; exit 2; fi; echo "build ok"`);
    box.ok(["project", "set", "app", "--check", command]);
    return command;
}

function breakBuild(box: Sandbox, broken: boolean): void {
    const flag = join(box.root, "broken");
    if (broken) writeFileSync(flag, "");
    else Bun.spawnSync(["rm", "-f", flag]);
}

function head(box: Sandbox, dir: string): string {
    return box.git(dir, ["rev-parse", "HEAD"]);
}

describe("declaring a project's check", () => {
    test("project set --check records it, list shows it, and none clears it", () => {
        const { box } = setup();
        box.ok(["project", "set", "app", "--check", "go build ./... && go test ./..."]);
        expect(box.ok(["project", "list"])).toContain('check="go build ./... && go test ./..."');
        const listed = JSON.parse(box.ok(["project", "list", "--json"])) as { check: string | null }[];
        expect(listed[0]?.check).toBe("go build ./... && go test ./...");
        expect(box.toli(["project", "set", "app", "--check", "  "]).stderr).toContain("--check needs a command");
        box.ok(["project", "set", "app", "--check", "none"]);
        expect(JSON.parse(box.ok(["project", "list", "--json"]))[0].check).toBeNull();
    });

    test("setup suggests a check from the repo's build files and flags it missing until declared", () => {
        const { box, dir } = setup();
        writeFileSync(join(dir, "go.mod"), "module example.com/app\n");
        writeFileSync(join(dir, "Dockerfile"), "FROM scratch\n");
        const missing = box.ok(["project", "setup", "app"]);
        expect(missing).toMatch(/\[ \] check\s+no build check declared/);
        expect(missing).toContain("go build ./... && go vet ./... && go test ./...");
        expect(missing).toContain("docker build");
        expect(box.ok(["project", "setup", "--all"])).toMatch(/app\t.*\bcheck\b/);
        box.ok(["project", "set", "app", "--check", "make build"]);
        expect(box.ok(["project", "setup", "app"])).toMatch(/\[x\] check\s+`make build`/);
    });

    test("the suggestion covers Go, Node and Rust, and none for an unknown repo", () => {
        const { dir } = setup();
        expect(checkSuggestion(dir)).toBeNull();
        writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { build: "tsc", test: "vitest" } }));
        expect(checkSuggestion(dir)).toBe("npm run build && npm test");
        writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
        expect(checkSuggestion(dir)).toBe("npm test");
        writeFileSync(join(dir, "Cargo.toml"), "[workspace]\n");
        expect(checkSuggestion(dir)).toContain("cargo check --workspace");
    });

    test("doctor lists the projects that declare no check", () => {
        const { box } = setup();
        const before = inProcess(box.root, () => {
            const found = projectChecks().find((check) => check.name === "project-check");
            expect(found?.level).toBe("warn");
            expect(found?.detail).toContain("app");
        });
        expect(before).toBe("");
        declareBuild(box);
        inProcess(box.root, () => {
            expect(projectChecks().find((check) => check.name === "project-check")?.level).toBe("ok");
        });
    });
});

describe("bin/toli commit and the declared check", () => {
    test("a project without a check still commits, with a loud warning", () => {
        const { box, dir } = setup();
        writeFileSync(join(dir, "a.txt"), "a\n");
        const committed = box.toli(["commit", "app", "-m", "add a", "--", "a.txt"]);
        expect(committed.code).toBe(0);
        expect(committed.stderr).toContain("WARNING: app declares no build check");
        expect(committed.stderr).toContain('bin/toli project set app --check "<command>"');
    });

    test("refused until the check passed on exactly these files; a failed check never counts", () => {
        const { box, dir } = setup();
        const command = declareBuild(box);
        const before = head(box, dir);
        writeFileSync(join(dir, "a.txt"), "a\n");
        const unchecked = box.toli(["commit", "app", "-m", "add a", "--", "a.txt"]);
        expect(unchecked.code).toBe(1);
        expect(unchecked.stderr).toContain(`app's declared check \`${command}\` has not passed`);
        expect(unchecked.stderr).toContain("bin/toli project check app");
        expect(head(box, dir)).toBe(before);

        breakBuild(box, true);
        const failed = box.toli(CHECK);
        expect(failed.code).toBe(1);
        expect(failed.stdout).toContain("build broken");
        expect(box.toli(["commit", "app", "-m", "add a", "--", "a.txt"]).code).toBe(1);
        expect(head(box, dir)).toBe(before);

        breakBuild(box, false);
        expect(box.ok(CHECK)).toContain("build ok");
        const landed = box.toli(["commit", "app", "-m", "add a", "--", "a.txt"]);
        expect(landed.code).toBe(0);
        expect(landed.stderr).toContain(`check: ${command} passed on this commit's exact tree`);
        expect(landed.stdout.trim()).toBe(head(box, dir));
        expect(head(box, dir)).not.toBe(before);
    });

    test("a pass is cached by tree: the same files never run the check twice, other files do", () => {
        const { box, dir } = setup();
        declareBuild(box);
        writeFileSync(join(dir, "a.txt"), "a\n");
        box.ok(CHECK);
        expect(box.ok(CHECK)).toContain("skipping the re-run");
        expect(runs(box)).toBe(1);
        // A pass on other files does not count: changing a.txt again after the check needs a new one.
        writeFileSync(join(dir, "a.txt"), "a, changed after the check\n");
        const stale = box.toli(["commit", "app", "-m", "add a", "--", "a.txt"]);
        expect(stale.code).toBe(1);
        expect(stale.stderr).toContain("has not passed");
        box.ok(CHECK);
        expect(runs(box)).toBe(2);
        box.ok(["commit", "app", "-m", "add a", "--", "a.txt"]);
    });

    test("in a shared checkout a pass on the files plus others' uncommitted edits lands with a warning", () => {
        const { box, dir } = setup();
        declareBuild(box);
        writeFileSync(join(dir, "mine.txt"), "mine\n");
        writeFileSync(join(dir, "theirs.txt"), "another jawan's edit\n");
        box.ok(CHECK);
        const landed = box.toli(["commit", "app", "-m", "add mine", "--", "mine.txt"]);
        expect(landed.code).toBe(0);
        expect(landed.stderr).toContain("other uncommitted paths (theirs.txt)");
        expect(landed.stderr).toContain("the push gate checks this commit's own tree");
        // The covering pass must hold the committed files exactly: a different mine.txt is refused.
        writeFileSync(join(dir, "mine2.txt"), "first\n");
        box.ok(CHECK);
        writeFileSync(join(dir, "mine2.txt"), "second\n");
        expect(box.toli(["commit", "app", "-m", "add mine2", "--", "mine2.txt"]).code).toBe(1);
    });

    test("a check whose files change while it runs records no pass", () => {
        const { box, dir } = setup();
        const marker = join(dir, "late.txt");
        const command = recipe(box, "build", `echo late > "${marker}"; echo built`);
        box.ok(["project", "set", "app", "--check", command]);
        writeFileSync(join(dir, "a.txt"), "a\n");
        const run = box.toli(CHECK);
        expect(run.code).toBe(1);
        expect(run.stderr).toContain("the checkout's files changed while it ran");
    });

    test("a failed check of the exact tree being committed refuses it, whatever an earlier pass covered", () => {
        const { box, dir } = setup();
        declareBuild(box);
        const before = head(box, dir);
        writeFileSync(join(dir, "mine.txt"), "mine\n");
        writeFileSync(join(dir, "theirs.txt"), "another jawan's edit\n");
        box.ok(CHECK);
        // The other edit goes away and the checkout's files are now exactly the commit's tree, which fails.
        Bun.spawnSync(["rm", "-f", join(dir, "theirs.txt")]);
        breakBuild(box, true);
        expect(box.toli(CHECK).code).toBe(1);
        const refused = box.toli(["commit", "app", "-m", "add mine", "--", "mine.txt"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("failed on this commit's exact tree");
        expect(head(box, dir)).toBe(before);
    });

    test("a merge lands only on a pass of the merged files; a failed check of the merge refuses it", () => {
        const { box, dir } = setup();
        const command = declareBuild(box);
        box.git(dir, ["switch", "--quiet", "-c", "upstream"]);
        const theirs = commitFile(box, dir, "theirs.txt");
        box.git(dir, ["switch", "--quiet", "main"]);
        const before = commitFile(box, dir, "ours.txt");
        const merge = ["commit", "app", "--merge", "upstream", "-m", "Merge upstream"];

        // Not started in the checkout: its files never held the merge, so no pass covers it.
        const unstarted = box.toli(merge);
        expect(unstarted.code).toBe(1);
        expect(unstarted.stderr).toContain(`app's declared check \`${command}\` has not passed`);
        expect(unstarted.stderr).toContain("git merge --no-commit upstream");
        expect(head(box, dir)).toBe(before);

        box.git(dir, ["merge", "--quiet", "--no-commit", "--no-ff", "upstream"]);
        breakBuild(box, true);
        expect(box.toli(CHECK).code).toBe(1);
        const failed = box.toli(merge);
        expect(failed.code).toBe(1);
        expect(failed.stderr).toContain("failed on this commit's exact tree");
        expect(head(box, dir)).toBe(before);

        breakBuild(box, false);
        expect(box.ok(CHECK)).toContain("build ok");
        const landed = box.toli(merge);
        expect(landed.code).toBe(0);
        expect(landed.stderr).toContain(`check: ${command} passed on this commit's exact tree`);
        expect(box.git(dir, ["rev-parse", "HEAD^1", "HEAD^2"])).toBe(`${before}\n${theirs}`);
    });

    test("a check during a merge in progress is told the merge's scope: HEAD to the merged files", () => {
        const { box, dir } = setup();
        // Scoped like a push gate: the changes since TOLI_CHECK_BASE when toli names it, else the last commit's.
        const scope = join(box.root, "scope");
        const command = recipe(
            box,
            "scoped",
            'if [ -n "${TOLI_CHECK_BASE:-}" ]; then git diff --name-only "$TOLI_CHECK_BASE"; ' +
                `else git diff --name-only HEAD^ HEAD; fi > "${scope}"; echo "merge \${TOLI_CHECK_MERGE:-none}" >> "${scope}"`,
        );
        box.ok(["project", "set", "app", "--check", command]);
        box.git(dir, ["switch", "--quiet", "-c", "upstream"]);
        const theirs = commitFile(box, dir, "theirs.txt");
        box.git(dir, ["switch", "--quiet", "main"]);
        commitFile(box, dir, "ours.txt");
        box.git(dir, ["merge", "--quiet", "--no-commit", "--no-ff", "upstream"]);
        box.ok(CHECK);
        // What the merge commit changes on its first parent, not the last commit's ours.txt.
        expect(readFileSync(scope, "utf8")).toBe(`theirs.txt\nmerge ${theirs}\n`);
    });

    test("a merge refuses a pass on its tree that ran without the merge in progress, until it is checked again", () => {
        const { box, dir } = setup();
        const command = declareBuild(box);
        box.git(dir, ["switch", "--quiet", "-c", "upstream"]);
        const theirs = commitFile(box, dir, "theirs.txt");
        box.git(dir, ["switch", "--quiet", "main"]);
        const before = commitFile(box, dir, "ours.txt");
        // The merge's exact files, checked before any merge started: the check never saw the merge's scope.
        box.git(dir, ["checkout", "upstream", "--", "theirs.txt"]);
        box.ok(CHECK);
        expect(runs(box)).toBe(1);
        box.git(dir, ["rm", "--quiet", "-f", "theirs.txt"]);
        box.git(dir, ["merge", "--quiet", "--no-commit", "--no-ff", "upstream"]);
        const merge = ["commit", "app", "--merge", "upstream", "-m", "Merge upstream"];
        const unscoped = box.toli(merge);
        expect(unscoped.code).toBe(1);
        expect(unscoped.stderr).toContain(`app's declared check \`${command}\` has not passed on this merge`);
        expect(unscoped.stderr).toContain("bin/toli project check app");
        expect(head(box, dir)).toBe(before);

        // Checked again with the merge in progress: the same tree runs once more, then the merge lands on it.
        expect(box.ok(CHECK)).toContain("build ok");
        expect(runs(box)).toBe(2);
        expect(box.ok(CHECK)).toContain("skipping the re-run");
        expect(runs(box)).toBe(2);
        const landed = box.toli(merge);
        expect(landed.code).toBe(0);
        expect(box.git(dir, ["rev-parse", "HEAD^1", "HEAD^2"])).toBe(`${before}\n${theirs}`);
    });
});

/** A gh stub whose `pr create` opens pull request `number` from `head`, which `pr list --head` then reports. */
function ghStub(box: Sandbox, head: string, number: number): string {
    const made = join(box.root, "gh-made");
    const url = `https://github.com/acme/app/pull/${number}`;
    const open = `[{"number":${number},"title":"T","state":"OPEN","isDraft":false,"headRefName":"${head}","baseRefName":"main","url":"${url}"}]`;
    return `case "$1 $2" in "auth status") exit 0;; "pr list") if [ -f "${made}" ]; then echo '${open}'; else echo "[]"; fi;; "pr create") touch "${made}"; echo ${url};; esac`;
}

describe("bin/toli push and pr create run or require the declared check on HEAD's tree", () => {
    function pushable(): { box: Sandbox; dir: string; sha: string } {
        const { box, dir } = setup();
        box.ok(["project", "set", "app", "--standing-push", "yes"]);
        box.git(dir, ["switch", "-c", "feature"]);
        return { box, dir, sha: commitFile(box, dir, "a.txt") };
    }

    function originHas(box: Sandbox, dir: string): string {
        return box.git(dir, ["ls-remote", "origin", "refs/heads/feature"]);
    }

    test("push refuses while the check fails on HEAD's tree and pushes once it passes", () => {
        const { box, dir, sha } = pushable();
        declareBuild(box);
        breakBuild(box, true);
        const refused = box.toli(["push", "app"]);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("refusing to push");
        expect(originHas(box, dir)).toBe("");
        breakBuild(box, false);
        box.ok(["push", "app"]);
        expect(originHas(box, dir)).toContain(sha);
    });

    test("a pass from commit time is reused at push: one run for check, commit and push", () => {
        const { box, dir } = pushable();
        declareBuild(box);
        writeFileSync(join(dir, "b.txt"), "b\n");
        box.ok(CHECK);
        box.ok(["commit", "app", "-m", "add b", "--", "b.txt"]);
        const pushed = box.ok(["push", "app"]);
        expect(pushed).toContain("skipping the re-run");
        expect(runs(box)).toBe(1);
        expect(originHas(box, dir)).toContain(head(box, dir));
    });

    test("push --gate with another recipe runs the declared check too", () => {
        const { box, dir } = pushable();
        declareBuild(box);
        const extra = recipe(box, "e2e", "echo e2e ok");
        box.ok(["push", "app", "--gate", extra]);
        expect(runs(box)).toBe(2);
        expect(originHas(box, dir)).toContain(head(box, dir));
    });

    test("pr create refuses until the check passed on HEAD's tree", () => {
        const { box, dir } = pushable();
        box.ok(["push", "app"]);
        const command = declareBuild(box);
        box.stub("gh", ghStub(box, "feature", 1));
        box.git(dir, ["remote", "set-url", "origin", "https://github.com/acme/app.git"]);
        box.git(dir, [
            "config",
            `url.${join(box.root, ".origin", "app.git")}.insteadOf`,
            "https://github.com/acme/app.git",
        ]);
        const create = ["pr", "create", "app", "--title", "T", "--body", "B"];
        const refused = box.toli(create);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(`app's declared check \`${command}\` has not passed on HEAD`);
        expect(refused.stderr).toContain("bin/toli project check app");
        box.ok(CHECK);
        expect(box.ok(create)).toBe("https://github.com/acme/app/pull/1");
    });

    test("pr create --head requires the check on the named head's tree, not the checkout's", () => {
        const { box, dir } = pushable();
        box.ok(["push", "app"]);
        const command = declareBuild(box);
        box.stub("gh", ghStub(box, "other", 2));
        box.git(dir, ["remote", "set-url", "origin", "https://github.com/acme/app.git"]);
        box.git(dir, [
            "config",
            `url.${join(box.root, ".origin", "app.git")}.insteadOf`,
            "https://github.com/acme/app.git",
        ]);
        box.ok(CHECK);
        box.git(dir, ["switch", "-c", "other"]);
        commitFile(box, dir, "o.txt");
        box.git(dir, ["push", "origin", "other"]);
        box.git(dir, ["switch", "feature"]);
        const create = ["pr", "create", "app", "--head", "other", "--title", "T", "--body", "B"];
        const refused = box.toli(create);
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(`app's declared check \`${command}\` has not passed on HEAD`);
        box.git(dir, ["switch", "other"]);
        box.ok(CHECK);
        box.git(dir, ["switch", "feature"]);
        expect(box.ok(create)).toBe("https://github.com/acme/app/pull/2");
    });

    test("push without a declared check warns loudly and still pushes", () => {
        const { box, dir, sha } = pushable();
        const pushed = box.toli(["push", "app"]);
        expect(pushed.code).toBe(0);
        expect(pushed.stderr).toContain("WARNING: app declares no build check");
        expect(originHas(box, dir)).toContain(sha);
        expect(readFileSync(join(box.root, "data", "pushes.jsonl"), "utf8")).toContain(sha);
    });
});
