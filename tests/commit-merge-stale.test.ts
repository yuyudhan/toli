// T309: `bin/toli commit --merge` without a `git merge` in progress builds the merge in a private index, but the
// checkout's working tree still holds the branch tip's copy of every file only the merged ref changed. Naming such a
// file (the paths of `git diff --name-only <ref>`, or a directory holding it) staged that old copy over the merge
// result: the commit kept the branch's version of every file the ref changed, with no conflict reported.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeCommit } from "../src/projects/commit.ts";
import { git, head, repo, useGitEnv } from "./commit-fixture.ts";
import { GIT_ENV } from "./helpers.ts";

// Real repos, the private index and gitleaks scans (see commit.test.ts).
setDefaultTimeout(180_000);
useGitEnv();

/** The guard scripts main changes after `feature` forks. */
const GUARDS = Array.from({ length: 6 }, (_, at) => `scripts/guards/g${at + 1}.sh`);

/** Write `files` under `dir`, creating their folders. */
function writeFiles(dir: string, files: Record<string, string>): void {
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, name, ".."), { recursive: true });
        writeFileSync(join(dir, name), text);
    }
}

/**
 * A repo where `main`, after `feature` forks, changes every guard script, adds scripts/guards/new.sh and edits
 * notes.md at its top, while `feature` edits notes.md at its bottom and b.txt (and, when `conflicting`, shared.txt,
 * which main changes too). The checkout is on `feature`, with no merge in progress. Returns it and main's tip.
 */
function diverged(conflicting: boolean): { dir: string; main: string } {
    const dir = repo({ "b.txt": "b\n", "shared.txt": "one\ntwo\nthree\n" });
    writeFiles(dir, {
        ...Object.fromEntries(GUARDS.map((file) => [file, `#!/bin/sh\necho ${file} old\n`])),
        "notes.md": "top\n\nmiddle\n\nbottom\n",
    });
    git(dir, ["add", "--all"]);
    git(dir, ["commit", "--quiet", "-m", "guards"]);
    git(dir, ["branch", "feature"]);
    writeFiles(dir, {
        ...Object.fromEntries(GUARDS.map((file) => [file, `#!/bin/sh\necho ${file} new\n`])),
        "scripts/guards/new.sh": "#!/bin/sh\necho new guard\n",
        "notes.md": "top from main\n\nmiddle\n\nbottom\n",
        ...(conflicting ? { "shared.txt": "one main\ntwo\nthree\n" } : {}),
    });
    git(dir, ["add", "--all"]);
    git(dir, ["commit", "--quiet", "-m", "main: new guards"]);
    const main = head(dir);
    git(dir, ["switch", "--quiet", "feature"]);
    writeFiles(dir, {
        "b.txt": "b from feature\n",
        "notes.md": "top\n\nmiddle\n\nbottom from feature\n",
        ...(conflicting ? { "shared.txt": "one feature\ntwo\nthree\n" } : {}),
    });
    git(dir, ["commit", "--quiet", "-am", "feature: b and notes"]);
    return { dir, main };
}

/** The tree `git merge-tree` writes for merging `theirs` into `ours`, with `resolved` files replacing its own. */
function mergeTree(dir: string, ours: string, theirs: string, resolved: Record<string, string> = {}): string {
    const merged = Bun.spawnSync(["git", "-C", dir, "merge-tree", "--write-tree", "--no-messages", ours, theirs], {
        env: { ...process.env, ...GIT_ENV },
        stdout: "pipe",
    });
    const tree = merged.stdout.toString().split("\n")[0] ?? "";
    if (Object.keys(resolved).length === 0) return tree;
    const index = { ...process.env, ...GIT_ENV, GIT_INDEX_FILE: join(dir, ".git", "test-merge-index") };
    const run = (args: string[], stdin?: string): string => {
        const proc = Bun.spawnSync(["git", "-C", dir, ...args], {
            env: index,
            stdout: "pipe",
            stderr: "pipe",
            ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
        });
        if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
        return proc.stdout.toString().trim();
    };
    run(["read-tree", tree]);
    for (const [file, text] of Object.entries(resolved)) {
        const blob = run(["hash-object", "-w", "--stdin"], text);
        run(["update-index", "--cacheinfo", `100644,${blob},${file}`]);
    }
    return run(["write-tree"]);
}

/** The message `land` throws (it must throw). */
function refusal(land: () => unknown): string {
    try {
        land();
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    throw new Error("expected a refusal, but the commit landed");
}

const RESOLUTION = "one main and feature\ntwo\nthree\n";

/** A random GitHub token shape, generated per run, that gitleaks' github-pat rule matches on its own. */
function token(): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    return `ghp_${Array.from(crypto.getRandomValues(new Uint8Array(36)), (byte) => alphabet[byte % 62]).join("")}`;
}

describe("bin/toli commit --merge never keeps the branch tip's old copy of a merged file (T309)", () => {
    test("naming every path that differs from the merged ref takes the merged ref's version of the files only it changed", () => {
        const { dir, main } = diverged(true);
        const before = head(dir);
        writeFileSync(join(dir, "shared.txt"), RESOLUTION);
        // What a committer resolving the conflict might name: every path differing between the branch and main.
        const named = git(dir, ["diff", "--name-only", main]).split("\n");
        expect(named).toEqual(expect.arrayContaining([...GUARDS, "scripts/guards/new.sh", "notes.md", "shared.txt"]));
        const committed = safeCommit({ dir, paths: named, merge: main, resolved: true, message: "Merge main" });
        for (const file of GUARDS) expect(git(dir, ["show", `${committed.sha}:${file}`])).toContain(" new");
        expect(git(dir, ["show", `${committed.sha}:scripts/guards/new.sh`])).toContain("new guard");
        expect(git(dir, ["show", `${committed.sha}:notes.md`])).toBe("top from main\n\nmiddle\n\nbottom from feature");
        expect(git(dir, ["rev-parse", `${committed.sha}^{tree}`])).toBe(
            mergeTree(dir, before, main, { "shared.txt": RESOLUTION }),
        );
        expect(committed.amended).toEqual([]);
        expect(committed.kept).toEqual(expect.arrayContaining([...GUARDS, "scripts/guards/new.sh", "notes.md"]));
        for (const file of GUARDS) expect(readFileSync(join(dir, file), "utf8")).toContain(" new");
        expect(git(dir, ["status", "--porcelain"])).toBe("");
    });

    test("naming a folder main changed, with a real fix in it, keeps main's other files and the fix", () => {
        const { dir, main } = diverged(false);
        const before = head(dir);
        writeFileSync(join(dir, "scripts/guards/g1.sh"), "#!/bin/sh\necho fixed on top of the merge\n");
        // The edited file is named by itself too: a merge refuses local changes to merged files it does not name.
        const committed = safeCommit({
            dir,
            paths: ["scripts", "scripts/guards/g1.sh"],
            merge: main,
            resolved: true,
            message: "Merge main",
        });
        expect(git(dir, ["show", `${committed.sha}:scripts/guards/g1.sh`])).toContain("fixed on top of the merge");
        for (const file of GUARDS.slice(1)) expect(git(dir, ["show", `${committed.sha}:${file}`])).toContain(" new");
        expect(git(dir, ["show", `${committed.sha}:scripts/guards/new.sh`])).toContain("new guard");
        expect(committed.amended).toEqual(["scripts/guards/g1.sh"]);
        expect(git(dir, ["rev-parse", `${committed.sha}^{tree}`])).toBe(
            mergeTree(dir, before, main, { "scripts/guards/g1.sh": "#!/bin/sh\necho fixed on top of the merge\n" }),
        );
        expect(git(dir, ["status", "--porcelain"])).toBe("");
    });

    test("a patch that puts back the branch tip's copy of a merged file is refused, naming it", () => {
        const { dir, main } = diverged(false);
        const before = head(dir);
        const diff = git(dir, ["diff", main, before, "--", "scripts/guards/g2.sh"]);
        const message = refusal(() =>
            safeCommit({
                dir,
                paths: [],
                patches: [{ name: "back.patch", diff: `${diff}\n` }],
                merge: main,
                resolved: true,
                message: "Merge main",
            }),
        );
        expect(message).toContain("scripts/guards/g2.sh");
        expect(message).toContain("branch tip's copy");
        expect(head(dir)).toBe(before);
    });

    test("the secrets scan reads the merged .gitleaksignore, not the branch's missing one", () => {
        const dir = repo({ "app.txt": "app\n" });
        git(dir, ["branch", "work"]);
        const key = token();
        writeFiles(dir, { "samples/key.txt": `${key}\n`, ".gitleaksignore": "samples/key.txt:github-pat:1\n" });
        git(dir, ["add", "--all"]);
        git(dir, ["commit", "--quiet", "-m", "main: a sample key, reviewed"]);
        const main = head(dir);
        git(dir, ["switch", "--quiet", "work"]);
        writeFileSync(join(dir, "app.txt"), "app on work\n");
        git(dir, ["commit", "--quiet", "-am", "work: app"]);
        const committed = safeCommit({
            dir,
            paths: [".gitleaksignore"],
            merge: main,
            resolved: true,
            message: "Merge main",
        });
        expect(git(dir, ["show", `${committed.sha}:.gitleaksignore`])).toBe("samples/key.txt:github-pat:1");
        expect(git(dir, ["show", `${committed.sha}:samples/key.txt`])).toBe(key);
    });
});
