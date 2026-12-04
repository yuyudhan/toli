// T1231: on a merge, `bin/toli commit`'s staged gitleaks scan diffs the merge result against the first parent only, so
// a secret an already-published branch holds was refused as if the merge added it (origin's release branch's test
// vector, with a merge tree equal to release's). A finding a parent reachable from a remote-tracking ref holds at the
// same path and content is not new; one only an unpublished branch or the resolution brings still refuses.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeCommit } from "../src/projects/commit.ts";
import { git, head, repo, useGitEnv } from "./commit-fixture.ts";
import { tempDir } from "./helpers.ts";

// Real repos and gitleaks scans (see commit.test.ts).
setDefaultTimeout(180_000);
useGitEnv();

/** A random GitHub token shape, generated per run, that gitleaks' github-pat rule matches on its own. */
function token(): string {
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    return `ghp_${Array.from(crypto.getRandomValues(new Uint8Array(36)), (byte) => alphabet[byte % 62]).join("")}`;
}

/** Commit `files` on the checkout's current branch. */
function commitFiles(dir: string, files: Record<string, string>, message: string): void {
    for (const [name, text] of Object.entries(files)) {
        mkdirSync(join(dir, name, ".."), { recursive: true });
        writeFileSync(join(dir, name), text);
    }
    git(dir, ["add", "--all"]);
    git(dir, ["commit", "--quiet", "-m", message]);
}

/** The test vector file holding `key` on line 4. */
const vectors = (key: string) => `{\n  "name": "vector",\n  "alg": "hmac",\n  "key": "${key}"\n}\n`;

/**
 * main, and branch `release` adding vectors/keys.json with a key on line 4 (no .gitleaksignore anywhere) and changing
 * app.txt; main changes app.txt too, a conflict when `conflicted`, else main.txt. When `publish`, release is pushed to
 * a bare `origin` and fetched, so `origin/release` tracks it. Returns the checkout on main.
 */
function released(conflicted: boolean, publish: boolean): { dir: string; key: string } {
    const dir = repo({ "app.txt": "app\n" });
    const key = token();
    git(dir, ["switch", "--quiet", "-c", "release"]);
    commitFiles(dir, { "vectors/keys.json": vectors(key), "app.txt": "app on release\n" }, "release: test vectors");
    git(dir, ["switch", "--quiet", "main"]);
    commitFiles(dir, { [conflicted ? "app.txt" : "main.txt"]: "app on main\n" }, "main: work");
    if (publish) {
        const origin = tempDir("origin");
        git(origin, ["init", "--quiet", "--bare"]);
        git(dir, ["remote", "add", "origin", origin]);
        git(dir, ["push", "--quiet", "origin", "release"]);
        git(dir, ["fetch", "--quiet", "origin"]);
    }
    return { dir, key };
}

describe("bin/toli commit --merge and a secret a parent already holds", () => {
    test("a merge of origin/release bringing its committed secret is accepted: the merge result adds nothing", () => {
        const { dir, key } = released(false, true);
        const release = git(dir, ["rev-parse", "origin/release"]);
        const merged = safeCommit({ dir, paths: [], merge: "origin/release", message: "Merge release" });
        expect(git(dir, ["rev-parse", `${merged.sha}^2`])).toBe(release);
        expect(readFileSync(join(dir, "vectors", "keys.json"), "utf8")).toContain(key);
    });

    test("the same secret coming only from an unpublished local branch is refused", () => {
        const { dir } = released(false, false);
        const before = head(dir);
        expect(() => safeCommit({ dir, paths: [], merge: "release", message: "Merge release" })).toThrow(
            "vectors/keys.json:4: github-pat",
        );
        expect(head(dir)).toBe(before);
    });

    test("an inherited secret is accepted where a resolution moved it, but a key the resolution writes is refused", () => {
        const { dir, key } = released(true, true);
        const before = head(dir);
        const land = () =>
            safeCommit({
                dir,
                paths: ["app.txt", "vectors/keys.json"],
                merge: "origin/release",
                resolved: true,
                message: "Merge release",
            });
        // The inherited key moves two lines down in the merge result; still the same secret at the same path.
        mkdirSync(join(dir, "vectors"), { recursive: true });
        writeFileSync(join(dir, "vectors", "keys.json"), `// fake\n// for tests\n${vectors(key)}`);
        // A key only the resolution writes, in the conflicted file, is in neither parent: refused, nothing moves.
        writeFileSync(join(dir, "app.txt"), `app on main and release\n${token()}\n`);
        expect(land).toThrow("app.txt:2: github-pat");
        expect(head(dir)).toBe(before);
        writeFileSync(join(dir, "app.txt"), "app on main and release\n");
        expect(git(dir, ["rev-list", "--parents", "-n", "1", land().sha]).split(" ")).toHaveLength(3);
    });

    test("a plain commit repeating a published secret its parent holds in that file is still refused", () => {
        const { dir, key } = released(false, true);
        git(dir, ["merge", "--quiet", "--no-edit", "origin/release"]);
        git(dir, ["push", "--quiet", "origin", "main"]);
        git(dir, ["fetch", "--quiet", "origin"]);
        const before = head(dir);
        // Line 4 stays as the parent has it; only a verbatim copy of it is added, which a merge would call inherited.
        writeFileSync(
            join(dir, "vectors", "keys.json"),
            `{\n  "name": "vector",\n  "alg": "hmac",\n  "key": "${key}"\n,  "copy": {\n  "key": "${key}"\n}\n}\n`,
        );
        expect(() => safeCommit({ dir, paths: ["vectors/keys.json"], message: "Copy the key" })).toThrow(
            "vectors/keys.json:6: github-pat",
        );
        expect(head(dir)).toBe(before);
    });
});
