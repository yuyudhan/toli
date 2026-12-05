// The base a project's changed-only check diffs against (T1635, src/forge/check-base.ts): TOLI_CHECK_BASE is the merge
// base with origin's copy of the integration branch, and a sealed pass counts only against the base it ran against.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, recipe, runs, setup } from "./gate-fixture.ts";
import type { Sandbox } from "./helpers.ts";

// Each check runs a real detached gate runner and waits on it.
setDefaultTimeout(60_000);

/** `bin/toli project check app`: run app's declared check on its checkout's files. */
const CHECK = ["project", "check", "app"];

function head(box: Sandbox, dir: string): string {
    return box.git(dir, ["rev-parse", "HEAD"]);
}

describe("a changed-only check sees the base it diffs against (T1635)", () => {
    /**
     * A check that, like a project's changed-only script, checks only the files changed since $TOLI_CHECK_BASE
     * (committed, uncommitted and untracked), says there is nothing to check without one, and fails on a BROKEN file.
     */
    function declareChangedOnly(box: Sandbox): void {
        const body = [
            'if [ -z "$TOLI_CHECK_BASE" ]; then echo "nothing to check"; exit 0; fi',
            'echo "base=$TOLI_CHECK_BASE merge=$TOLI_CHECK_MERGE"',
            'changed=$( { git diff --name-only "$TOLI_CHECK_BASE"; git ls-files --others --exclude-standard; } | sort -u)',
            'echo "checked:" $changed',
            'for f in $changed; do if grep -q BROKEN "$f" 2>/dev/null; then echo "$f is broken"; exit 3; fi; done',
        ].join("\n");
        box.ok(["project", "set", "app", "--check", recipe(box, "changed", body)]);
    }

    test("the check diffs against the merge base with origin, and a pass on another base is not reused", () => {
        const { box, dir } = setup();
        declareChangedOnly(box);
        const seed = head(box, dir);
        writeFileSync(join(dir, "a.txt"), "BROKEN\n");
        const broken = box.toli(CHECK);
        expect(broken.stdout).toContain("a.txt is broken");
        expect(broken.code).toBe(1);
        expect(box.toli(["commit", "app", "-m", "add a", "--", "a.txt"]).code).toBe(1);
        expect(head(box, dir)).toBe(seed);

        writeFileSync(join(dir, "a.txt"), "fine\n");
        const passed = box.ok(CHECK);
        expect(passed).toContain(`base=${seed} merge=\n`);
        expect(passed).toContain("checked: a.txt\n");
        box.ok(["commit", "app", "-m", "add a", "--", "a.txt"]);
        const committed = head(box, dir);
        expect(committed).not.toBe(seed);
        // Origin moves to the commit: the same files now diff against another base, so that pass is not reused.
        box.git(dir, ["push", "--quiet", "origin", "HEAD:main"]);
        const again = box.ok(CHECK);
        expect(again).not.toContain("skipping the re-run");
        expect(again).toContain(`base=${committed} merge=\n`);
        expect(runs(box)).toBe(3);
    });

    test("during a merge the check gets the merged commit, and the merge lands on that pass", () => {
        const { box, dir } = setup();
        declareChangedOnly(box);
        box.git(dir, ["switch", "--quiet", "-c", "upstream"]);
        const theirs = commitFile(box, dir, "theirs.txt");
        box.git(dir, ["switch", "--quiet", "main"]);
        box.git(dir, ["merge", "--quiet", "--no-commit", "--no-ff", "upstream"]);
        expect(box.ok(CHECK)).toContain(`merge=${theirs}\n`);
        box.ok(["commit", "app", "--merge", "upstream", "-m", "Merge upstream"]);
        expect(box.git(dir, ["rev-parse", "HEAD^2"])).toBe(theirs);
    });

    test("gate check refuses a pass once origin moved its base, until the gate runs against the new one", () => {
        const { box, dir } = setup();
        const verify = recipe(box, "verify", "echo ok");
        const ask = ["gate", "check", "app", "--recipe", verify];
        commitFile(box, dir, "b.txt");
        box.ok(["gate", "run", "app", "--recipe", verify]);
        expect(box.toli(ask).code).toBe(0);
        box.git(dir, ["push", "--quiet", "origin", "HEAD:main"]);
        const moved = box.toli(ask);
        expect(moved.code).toBe(1);
        expect(moved.stderr).toContain("has not passed");
        expect(box.ok(["gate", "run", "app", "--recipe", verify])).toContain("running it again, told this scope");
        expect(box.toli(ask).code).toBe(0);
    });
});
