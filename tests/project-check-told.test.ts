// What `bin/toli project check` tells a project's declared check about the commit its checkout's files make
// (src/forge/gate-runner.ts checkScope): TOLI_CHECK_BASE, the merge base with origin's integration branch (else the
// commit they land on), TOLI_CHECK_MERGE, the commits a `git merge` in progress merges, and TOLI_CHECK_COMMIT, the
// commit of exactly the checked files, so a check that judges committed content judges what `bin/toli commit` then
// lands rather than HEAD.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitFile, recipe, setup } from "./gate-fixture.ts";

// Each check runs a real detached gate runner and waits on it.
setDefaultTimeout(60_000);

/** `bin/toli project check app`: run app's declared check on its checkout's files. */
const CHECK = ["project", "check", "app"];

describe("what a project's check is told about the commit its files make", () => {
    test("a check during a merge in progress is told the merge's scope: the branch's base to the merged files", () => {
        const { box, dir } = setup();
        // Scoped like a push gate: the changes since TOLI_CHECK_BASE when toli names it, else the last commit's.
        const scope = join(box.root, "scope");
        const command = recipe(
            box,
            "scoped",
            `if [ -n "\${TOLI_CHECK_BASE:-}" ]; then git diff --name-only "$TOLI_CHECK_BASE"; ` +
                `else git diff --name-only HEAD^ HEAD; fi > "${scope}"; echo "merge \${TOLI_CHECK_MERGE:-none}" >> "${scope}"; ` +
                `git rev-parse "\${TOLI_CHECK_COMMIT:-HEAD}^@" >> "${scope}"`,
        );
        box.ok(["project", "set", "app", "--check", command]);
        box.git(dir, ["switch", "--quiet", "-c", "upstream"]);
        const theirs = commitFile(box, dir, "theirs.txt");
        box.git(dir, ["switch", "--quiet", "main"]);
        const ours = commitFile(box, dir, "ours.txt");
        box.git(dir, ["merge", "--quiet", "--no-commit", "--no-ff", "upstream"]);
        box.ok(CHECK);
        // What the branch changes since origin's main, the merge included, not only the last commit's ours.txt; the
        // commit the checked files make is that merge commit, on HEAD and the merged commit.
        expect(readFileSync(scope, "utf8")).toBe(`ours.txt\ntheirs.txt\nmerge ${theirs}\n${ours}\n${theirs}\n`);

        // With no integration branch known, the base is HEAD, what the merge commit changes on its first parent; the
        // pass against origin's base does not count for it, so the check runs again.
        box.git(dir, ["remote", "set-head", "origin", "--delete"]);
        box.ok(CHECK);
        expect(readFileSync(scope, "utf8")).toBe(`theirs.txt\nmerge ${theirs}\n${ours}\n${theirs}\n`);
    });

    test("a check on uncommitted files is told the commit they make, which a guard of committed content judges", () => {
        const { box, dir } = setup();
        // A guard over committed content, as a push gate judges its tip (T5187): TOLI_CHECK_COMMIT's files, else HEAD's.
        const seen = join(box.root, "seen");
        const command = recipe(
            box,
            "guard",
            `tip="\${TOLI_CHECK_COMMIT:-HEAD}"; v="$(git show "$tip:version.txt")"; ` +
                `printf '%s\\n' "$(git rev-parse "$tip")" "$(git rev-parse "$tip^")" "$v" > "${seen}"; ` +
                'if [ "$v" != 2 ]; then echo "version $v is not 2"; exit 1; fi; echo "guard ok"',
        );
        box.ok(["project", "set", "app", "--check", command]);
        writeFileSync(join(dir, "version.txt"), "1\n");
        box.git(dir, ["add", "version.txt"]);
        box.git(dir, ["commit", "--quiet", "-m", "version 1"]);
        const before = box.git(dir, ["rev-parse", "HEAD"]);
        const parent = box.git(dir, ["rev-parse", "HEAD^"]);

        // A clean checkout: the commit judged is HEAD itself, as before.
        expect(box.toli(CHECK).code).toBe(1);
        expect(readFileSync(seen, "utf8")).toBe(`${before}\n${parent}\n1\n`);

        // The fix is only in the working tree, rewritten at the same size within the second of the commit: the guard
        // judges the commit it makes on HEAD, not HEAD.
        writeFileSync(join(dir, "version.txt"), "2\n");
        expect(box.ok(CHECK)).toContain("guard ok");
        const [candidate, base, version] = readFileSync(seen, "utf8").trimEnd().split("\n");
        expect([base, version]).toEqual([before, "2"]);
        expect(candidate).not.toBe(before);
        expect(box.git(dir, ["rev-parse", "HEAD"])).toBe(before);

        const landed = box.toli(["commit", "app", "-m", "version 2", "--", "version.txt"]);
        expect(landed.code).toBe(0);
        expect(landed.stderr).toContain(`check: ${command} passed on this commit's exact tree`);
        expect(box.git(dir, ["rev-parse", "HEAD^{tree}"])).toBe(box.git(dir, ["rev-parse", `${candidate}^{tree}`]));
    });
});
