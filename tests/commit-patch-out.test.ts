import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitCommand } from "../src/projects/commit.ts";
import { commandIn, type Sandbox, sandbox, tempDir } from "./helpers.ts";
import { releaseInstall } from "./release-fixture.ts";

/** The sandbox root as a release install: detached at v0.1.0, no `develop` branch. */
function install(): Sandbox {
    const box = sandbox();
    releaseInstall(box, "v0.1.0");
    return box;
}

/** Everything that would show a commit landed: HEAD, every ref, and the object counts. */
const state = (box: Sandbox): string =>
    [
        box.git(box.root, ["rev-parse", "HEAD"]),
        box.git(box.root, ["for-each-ref"]),
        box.git(box.root, ["count-objects", "-v"]),
    ].join("\n");

/**
 * Point the install's origin at a fresh bare repo whose `develop` is the installed release plus one commit made by
 * `edit` in a clone of it (develop moved on since the release); returns that develop tip.
 */
function movedDevelop(box: Sandbox, edit: (clone: string) => void): string {
    const parent = tempDir("patch-onto-origin");
    const bare = join(parent, "toli.git");
    const clone = join(parent, "work");
    box.git(parent, ["init", "--quiet", "--bare", bare]);
    box.git(box.root, ["push", "--quiet", bare, "HEAD:refs/heads/develop"]);
    box.git(parent, ["clone", "--quiet", "--branch", "develop", bare, clone]);
    edit(clone);
    box.git(clone, ["add", "-A"]);
    box.git(clone, ["commit", "--quiet", "-m", "Move develop"]);
    box.git(clone, ["push", "--quiet", "origin", "develop"]);
    box.git(box.root, ["remote", "set-url", "origin", bare]);
    return box.git(clone, ["rev-parse", "HEAD"]);
}

/** Replace `from` with `to` in `file`. */
function rewrite(file: string, from: string, to: string): void {
    const text = readFileSync(file, "utf8");
    if (!text.includes(from)) throw new Error(`${file} has no "${from}"`);
    writeFileSync(file, text.replace(from, to));
}

describe("bin/toli commit toli on a release install", () => {
    test("a plain commit is refused and names --patch-out", () => {
        const box = install();
        const commit = commandIn(box.root, commitCommand);
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        const before = state(box);
        expect(() => commit(["toli", "-m", "Add notes", "--", "notes.txt"])).toThrow("--patch-out");
        expect(state(box)).toBe(before);
    });

    test("--patch-out writes a patch and its sha256 and moves nothing", () => {
        const box = install();
        const commit = commandIn(box.root, commitCommand);
        const changelog = `${readFileSync(join(box.root, "CHANGELOG.md"), "utf8")}\n- Unreleased line\n`;
        writeFileSync(join(box.root, "CHANGELOG.md"), changelog);
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        const before = state(box);
        const file = join(tempDir("patch-out"), "outbox", "T1.patch");

        const output = commit(["toli", "-m", "Add notes", "--patch-out", file, "--", "CHANGELOG.md", "notes.txt"]);

        const patch = readFileSync(file, "utf8");
        const sha256 = createHash("sha256").update(patch).digest("hex");
        expect(readFileSync(`${file}.sha256`, "utf8")).toBe(`${sha256}  T1.patch\n`);
        expect(output).toContain(`sha256: ${sha256}`);
        expect(patch).toContain("Subject: [PATCH] Add notes");
        // Nothing the commit would have written exists in the checkout: no ref moved, no object landed.
        expect(state(box)).toBe(before);
        expect(box.git(box.root, ["status", "--porcelain"])).toBe("M CHANGELOG.md\n?? notes.txt");

        // The patch applies on a clone of the release and reproduces the working-tree files.
        const clone = join(tempDir("patch-out-clone"), "toli");
        box.git(tempDir("patch-out-parent"), ["clone", "--quiet", box.root, clone]);
        box.git(clone, ["am", "--quiet", file]);
        expect(readFileSync(join(clone, "CHANGELOG.md"), "utf8")).toBe(changelog);
        expect(readFileSync(join(clone, "notes.txt"), "utf8")).toBe("a\n");
        expect(box.git(clone, ["log", "-1", "--format=%s"])).toBe("Add notes");
    });

    test("--patch-out refuses a merge, a missing path and an unchanged tree; nothing is written", () => {
        const box = install();
        const commit = commandIn(box.root, commitCommand);
        const dir = tempDir("patch-out-none");
        mkdirSync(dir, { recursive: true });
        const file = join(dir, "x.patch");
        expect(() => commit(["toli", "-m", "m", "--patch-out", file, "--merge", "v0.1.0"])).toThrow(
            "cannot carry a merge",
        );
        expect(() => commit(["toli", "-m", "m", "--patch-out", file])).toThrow("a patch needs paths");
        expect(() => commit(["toli", "-m", "m", "--patch-out", file, "--", "CHANGELOG.md"])).toThrow(
            "nothing to commit",
        );
        expect(existsSync(file)).toBe(false);
    });
});

describe("bin/toli commit toli --patch-out --onto <ref> on a release install", () => {
    test("--onto develop --fetch fetches develop into refs/toli/develop and builds the patch on its tip", () => {
        const box = install();
        const commit = commandIn(box.root, commitCommand);
        const tip = movedDevelop(box, (clone) => {
            writeFileSync(join(clone, "other.txt"), "develop only\n");
            rewrite(join(clone, "package.json"), '"0.1.0"', '"0.2.0-dev"');
        });
        // The commit's hooks run on the new base's tree: other.txt exists only on develop.
        const hook = join(box.root, ".git", "hooks", "pre-commit");
        mkdirSync(join(box.root, ".git", "hooks"), { recursive: true });
        writeFileSync(hook, '#!/bin/sh\ncat other.txt > "$(git rev-parse --git-common-dir)/hook-saw"\n');
        chmodSync(hook, 0o755);
        const changelog = `${readFileSync(join(box.root, "CHANGELOG.md"), "utf8")}\n- Unreleased line\n`;
        writeFileSync(join(box.root, "CHANGELOG.md"), changelog);
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        const head = box.git(box.root, ["rev-parse", "HEAD"]);
        const file = join(tempDir("patch-onto"), "T1.patch");

        const output = commit([
            "toli",
            "-m",
            "Add notes",
            "--patch-out",
            file,
            "--onto",
            "develop",
            "--fetch",
            "--",
            "CHANGELOG.md",
            "notes.txt",
        ]);

        expect(output).toContain(`on: ${tip.slice(0, 12)} (develop; 2 files: CHANGELOG.md, notes.txt)`);
        expect(box.git(box.root, ["rev-parse", "refs/toli/develop"])).toBe(tip);
        expect(readFileSync(join(box.root, ".git", "hook-saw"), "utf8")).toBe("develop only\n");
        // The install itself did not move: HEAD, its working tree and no branch.
        expect(box.git(box.root, ["rev-parse", "HEAD"])).toBe(head);
        expect(box.git(box.root, ["for-each-ref", "--format=%(refname)", "refs/heads"])).toBe("");
        expect(box.git(box.root, ["status", "--porcelain"])).toBe("M CHANGELOG.md\n?? notes.txt");
        // The patch applies on develop with plain `git am` (no -3), keeping develop's change and adding this one.
        const clone = join(tempDir("patch-onto-clone"), "toli");
        box.git(tempDir("patch-onto-parent"), [
            "clone",
            "--quiet",
            "--branch",
            "develop",
            box.git(box.root, ["remote", "get-url", "origin"]),
            clone,
        ]);
        box.git(clone, ["am", "--quiet", file]);
        expect(box.git(clone, ["rev-parse", "HEAD~1"])).toBe(tip);
        expect(readFileSync(join(clone, "CHANGELOG.md"), "utf8")).toBe(changelog);
        expect(readFileSync(join(clone, "notes.txt"), "utf8")).toBe("a\n");
        expect(readFileSync(join(clone, "other.txt"), "utf8")).toBe("develop only\n");
    });

    test("a named path whose change does not apply on the base is refused by name; nothing is written", () => {
        const box = install();
        const commit = commandIn(box.root, commitCommand);
        movedDevelop(box, (clone) => rewrite(join(clone, "CHANGELOG.md"), "- Feature of v0.1.0", "- Reworded"));
        rewrite(join(box.root, "CHANGELOG.md"), "- Feature of v0.1.0", "- Mine");
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        const file = join(tempDir("patch-onto-refused"), "T1.patch");
        const run = () =>
            commit([
                "toli",
                "-m",
                "m",
                "--patch-out",
                file,
                "--onto",
                "develop",
                "--fetch",
                "--",
                "CHANGELOG.md",
                "notes.txt",
            ]);
        expect(run).toThrow(
            /the change to CHANGELOG\.md \(HEAD [0-9a-f]{12} to the working tree\) does not apply onto develop/,
        );
        expect(run).not.toThrow(/notes\.txt/);
        expect(existsSync(file)).toBe(false);
    });

    test("--onto needs --patch-out and a commit; --fetch needs --onto", () => {
        const box = install();
        const commit = commandIn(box.root, commitCommand);
        writeFileSync(join(box.root, "notes.txt"), "a\n");
        const file = join(tempDir("patch-onto-args"), "x.patch");
        expect(() => commit(["toli", "-m", "m", "--onto", "v0.1.0", "--", "notes.txt"])).toThrow(
            "--onto <ref> goes with --patch-out",
        );
        expect(() => commit(["toli", "-m", "m", "--patch-out", file, "--fetch", "--", "notes.txt"])).toThrow(
            "--fetch goes with --onto",
        );
        expect(() => commit(["toli", "-m", "m", "--patch-out", file, "--onto", "develop", "--", "notes.txt"])).toThrow(
            "add --fetch",
        );
        expect(existsSync(file)).toBe(false);
    });
});
