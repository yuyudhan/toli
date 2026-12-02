// `bin/toli workspace prune` deletes this machine's own local branches once origin's main holds their content, each
// saved to a bundle first, and never a branch with work origin lacks or one checked out anywhere (T4579).
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

/** Commit `file` on the clone's current branch; returns the new commit's sha. */
function commitFile(box: Sandbox, dir: string, file: string): string {
    writeFileSync(join(dir, file), `${file}\n`);
    box.git(dir, ["add", file]);
    box.git(dir, ["commit", "--quiet", "-m", file]);
    return box.git(dir, ["rev-parse", "HEAD"]).trim();
}

function branchExists(box: Sandbox, clone: string, branch: string): boolean {
    return box.git(clone, ["branch", "--list", branch]).trim() !== "";
}

describe("landed branch prune", () => {
    test("deletes landed own branches after bundling them; keeps unlanded, checked-out and foreign ones", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const clone = withProject(box, "app");

        // Landed as an ancestor: fast-forwarded into main and pushed.
        box.git(clone, ["switch", "--quiet", "-c", "toli/m1/T10-ancestor"]);
        const ancestor = commitFile(box, clone, "ancestor.txt");
        box.git(clone, ["switch", "--quiet", "main"]);
        box.git(clone, ["merge", "--quiet", "--ff-only", "toli/m1/T10-ancestor"]);
        // Landed as an equivalent patch: cherry-picked onto main under a new sha (a squash or rebase merge).
        box.git(clone, ["switch", "--quiet", "-c", "app/m1/T11-patch"]);
        const patch = commitFile(box, clone, "patch.txt");
        box.git(clone, ["switch", "--quiet", "main"]);
        // main moves on first, so the cherry-pick gets a parent, and a sha, of its own.
        commitFile(box, clone, "other.txt");
        box.git(clone, ["cherry-pick", patch]);
        box.git(clone, ["push", "--quiet", "origin", "main"]);
        // Not landed: a commit origin has nowhere.
        box.git(clone, ["switch", "--quiet", "-c", "toli/m1/T12-open"]);
        commitFile(box, clone, "open.txt");
        box.git(clone, ["switch", "--quiet", "main"]);
        // Landed but checked out in a worktree with uncommitted changes.
        const worktree = join(box.root, "elsewhere", "wt");
        box.git(clone, ["worktree", "add", "--quiet", "-b", "toli/m1/T14-dirty", worktree, "main"]);
        writeFileSync(join(worktree, "wip.txt"), "wip\n");
        // Landed, but not this machine's own: other machines' branches (toli-made too), a legacy `toli/T<n>-…` branch
        // of a task this machine has no record of, and a hand-made one.
        box.git(clone, ["branch", "app/m2/T15-elsewhere", "main"]);
        box.git(clone, ["branch", "toli/m2/T1-x", "main"]);
        box.git(clone, ["branch", "toli/T99-unknown", "main"]);
        box.git(clone, ["branch", "feature/by-hand", "main"]);
        // Landed legacy `toli/T<n>-…` branch of one of this machine's own tasks.
        box.ok(["task", "add", "app", "Legacy"]);
        box.git(clone, ["branch", "toli/T1-legacy", "main"]);
        // Landed and checked out in the clone itself.
        box.git(clone, ["switch", "--quiet", "-c", "toli/m1/T13-here"]);

        const dry = box.ok(["workspace", "prune", "--dry-run"]);
        expect(dry).toContain("would delete\tapp\tbranch toli/m1/T10-ancestor\tancestor of origin/main");
        expect(dry).toContain(
            "would delete\tapp\tbranch app/m1/T11-patch\tevery commit patch-equivalent on origin/main",
        );
        expect(branchExists(box, clone, "toli/m1/T10-ancestor")).toBe(true);
        expect(branchExists(box, clone, "app/m1/T11-patch")).toBe(true);
        const bundles = join(box.root, "data", "projects", "app", "branch-bundles");
        expect(existsSync(bundles)).toBe(false);

        const pruned = box.ok(["workspace", "prune"]);
        expect(pruned).toMatch(
            /deleted\tapp\tbranch toli\/m1\/T10-ancestor\tancestor of origin\/main\tbundle data\/projects\/app\/branch-bundles\/toli__m1__T10-ancestor-[0-9a-f]{40}\.bundle/,
        );
        expect(pruned).toContain("deleted\tapp\tbranch app/m1/T11-patch\tevery commit patch-equivalent on origin/main");
        expect(pruned).toContain("kept\tapp\tbranch toli/m1/T12-open\t1 commit not on origin/main");
        expect(pruned).toMatch(/kept\tapp\tbranch toli\/m1\/T13-here\tchecked out in [^\t\n]*projects\/app\n/);
        expect(pruned).toMatch(
            /kept\tapp\tbranch toli\/m1\/T14-dirty\tchecked out in [^\t\n]+ with uncommitted changes/,
        );
        expect(pruned).not.toContain("T15-elsewhere");
        expect(pruned).not.toContain("toli/m2/T1-x");
        expect(pruned).not.toContain("toli/T99-unknown");
        expect(pruned).not.toContain("feature/by-hand");
        expect(pruned).toContain("deleted\tapp\tbranch toli/T1-legacy\tancestor of origin/main");
        expect(branchExists(box, clone, "toli/m1/T10-ancestor")).toBe(false);
        expect(branchExists(box, clone, "app/m1/T11-patch")).toBe(false);
        const kept = ["toli/m1/T12-open", "toli/m1/T13-here", "toli/m1/T14-dirty", "app/m2/T15-elsewhere"];
        for (const branch of [...kept, "toli/m2/T1-x", "toli/T99-unknown"])
            expect(branchExists(box, clone, branch)).toBe(true);
        expect(existsSync(join(worktree, "wip.txt"))).toBe(true);

        // Each bundle restores its branch at the deleted tip.
        expect(readdirSync(bundles).sort()).toEqual([
            `app__m1__T11-patch-${patch}.bundle`,
            expect.stringMatching(/^toli__T1-legacy-[0-9a-f]{40}\.bundle$/),
            `toli__m1__T10-ancestor-${ancestor}.bundle`,
        ]);
        for (const [branch, sha] of [
            ["toli/m1/T10-ancestor", ancestor],
            ["app/m1/T11-patch", patch],
        ] as const) {
            const bundle = join(bundles, `${branch.replaceAll("/", "__")}-${sha}.bundle`);
            box.git(clone, ["fetch", "--quiet", bundle, `refs/heads/${branch}:refs/heads/${branch}`]);
            expect(box.git(clone, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(sha);
        }
    }, 60_000);
});
