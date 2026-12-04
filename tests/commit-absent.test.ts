import { describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeCommit } from "../src/projects/commit.ts";
import { git, head, repo, useGitEnv } from "./commit-fixture.ts";
import { GIT_ENV } from "./helpers.ts";

useGitEnv();

/** `git merge --no-ff --no-commit upstream` as a jawan runs it; a conflicted merge exits 1 and stays in progress. */
function startMerge(dir: string): void {
    const proc = Bun.spawnSync(["git", "-C", dir, "merge", "--no-ff", "--no-commit", "upstream"], {
        env: { ...process.env, ...GIT_ENV },
        stdout: "pipe",
        stderr: "pipe",
    });
    if (proc.exitCode !== 0 && proc.exitCode !== 1) throw new Error(`git merge: ${proc.stderr.toString()}`);
    expect(existsSync(join(dir, ".git", "MERGE_HEAD"))).toBe(true);
}

/**
 * A repo where `upstream` modifies gone.rs, changes kept.rs and adds added.rs, while `main` deletes gone.rs
 * (delete/modify) or, when `mainModifies`, changes it while upstream deletes it (modify/delete). Returns main's tip.
 */
function deleting(mainModifies: boolean): { dir: string; before: string; upstream: string } {
    const dir = repo({ "gone.rs": "fn gone() {}\n", "kept.rs": "fn kept() {}\n" });
    git(dir, ["switch", "--quiet", "-c", "upstream"]);
    if (mainModifies) git(dir, ["rm", "--quiet", "gone.rs"]);
    else writeFileSync(join(dir, "gone.rs"), "fn gone() { upstream() }\n");
    writeFileSync(join(dir, "kept.rs"), "fn kept() { upstream() }\n");
    writeFileSync(join(dir, "added.rs"), "fn added() {}\n");
    git(dir, ["add", "--all"]);
    git(dir, ["commit", "--quiet", "-m", "upstream work"]);
    const upstream = head(dir);
    git(dir, ["switch", "--quiet", "main"]);
    if (mainModifies) writeFileSync(join(dir, "gone.rs"), "fn gone() { main() }\n");
    else git(dir, ["rm", "--quiet", "gone.rs"]);
    git(dir, ["commit", "--quiet", "-am", "main work"]);
    return { dir, before: head(dir), upstream };
}

describe("bin/toli commit with named paths absent from the working tree", () => {
    test("--merge --resolved commits conflicted paths resolved by deleting them, absent from the merge result", () => {
        const query = "line 1\nline 2\nline 3\nline 4\nline 5\n";
        const dir = repo({ "query.json": query, "old.json": "old\n" });
        // Both sides rename query.json (rename/rename: merge-tree drops query.json from its result) and upstream
        // deletes old.json, which the branch modifies (modify/delete).
        git(dir, ["switch", "--quiet", "-c", "upstream"]);
        git(dir, ["mv", "query.json", "upstream.json"]);
        git(dir, ["rm", "--quiet", "old.json"]);
        git(dir, ["commit", "--quiet", "-m", "upstream: rename query, drop old"]);
        git(dir, ["switch", "--quiet", "main"]);
        git(dir, ["mv", "query.json", "main.json"]);
        writeFileSync(join(dir, "old.json"), "old, changed on main\n");
        git(dir, ["commit", "--quiet", "-am", "main: rename query, change old"]);
        const before = head(dir);
        // Resolved: keep main.json; query.json, upstream.json and old.json are gone from the working tree.
        rmSync(join(dir, "old.json"));
        const paths = ["query.json", "main.json", "upstream.json", "old.json"];
        expect(() =>
            safeCommit({ dir, paths: [...paths, "nope.json"], merge: "upstream", resolved: true, message: "Merge" }),
        ).toThrow(
            "refusing: nope.json not in the working tree or the commit, and not among the paths merging upstream",
        );
        expect(head(dir)).toBe(before);
        const merged = safeCommit({ dir, paths, merge: "upstream", resolved: true, message: "Merge upstream" });
        expect(git(dir, ["rev-list", "--parents", "-n", "1", merged.sha]).split(" ")).toEqual([
            merged.sha,
            before,
            git(dir, ["rev-parse", "upstream"]),
        ]);
        expect(git(dir, ["ls-tree", "--name-only", merged.sha])).toBe("main.json");
        expect(git(dir, ["status", "--porcelain"])).toBe("");
    });

    test("a named path in neither the working tree nor the commit is refused", () => {
        const dir = repo({ "a.txt": "a\n" });
        writeFileSync(join(dir, "a.txt"), "a changed\n");
        const before = head(dir);
        expect(() => safeCommit({ dir, paths: ["a.txt", "missing.txt"], message: "Change a" })).toThrow(
            "refusing: missing.txt not in the working tree or the commit; nothing was committed",
        );
        expect(head(dir)).toBe(before);
    });

    // T4992. Without a `git merge` in progress the working tree never held added.rs, so its absence there is the branch
    // tip's (T309 keeps the merge result for it); with one, the merge wrote it and deleting it is the resolution.
    for (const mainModifies of [false, true])
        for (const adopted of [false, true])
            test(`a ${mainModifies ? "modify/delete" : "delete/modify"} conflict resolved by deleting is absent from the merge commit${adopted ? ", and so is a file the ref adds deleted during the git merge" : ""}`, () => {
                const { dir, before, upstream } = deleting(mainModifies);
                if (adopted) startMerge(dir);
                rmSync(join(dir, "gone.rs"), { force: true });
                if (adopted) rmSync(join(dir, "added.rs"));
                const merged = safeCommit({
                    dir,
                    paths: adopted ? ["gone.rs", "added.rs"] : ["gone.rs"],
                    merge: adopted ? upstream : "upstream",
                    resolved: true,
                    message: "Merge upstream",
                });
                expect(git(dir, ["rev-list", "--parents", "-n", "1", merged.sha]).split(" ")).toEqual([
                    merged.sha,
                    before,
                    upstream,
                ]);
                expect(git(dir, ["ls-tree", "--name-only", merged.sha])).toBe(
                    adopted ? "kept.rs" : "added.rs\nkept.rs",
                );
                expect(git(dir, ["show", `${merged.sha}:kept.rs`])).toBe("fn kept() { upstream() }");
                expect(existsSync(join(dir, "gone.rs"))).toBe(false);
                expect(existsSync(join(dir, "added.rs"))).toBe(!adopted);
                expect(git(dir, ["status", "--porcelain"])).toBe("");
            });
});
