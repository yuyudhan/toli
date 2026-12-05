import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeCommit } from "../src/projects/commit.ts";
import { git, head, repo, useGitEnv } from "./commit-fixture.ts";

// Real repos and a real pre-commit hook, as in commit.test.ts: allow for a loaded machine.
setDefaultTimeout(180_000);
useGitEnv();

/**
 * Install a pre-commit hook that runs `body` (bash) once: it records in `<git-common-dir>/<marker>` what it printed,
 * and on a later run (toli's retry) does nothing. Returns the marker's path.
 */
function onceHook(dir: string, marker: string, body: string): string {
    const hooks = join(dir, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    const file = join(hooks, "pre-commit");
    const lines = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `marker="$(git rev-parse --path-format=absolute --git-common-dir)/${marker}"`,
        '[[ -e "$marker" ]] && exit 0',
        `{ ${body}; } > "$marker"`,
    ];
    writeFileSync(file, `${lines.join("\n")}\n`);
    chmodSync(file, 0o755);
    return join(dir, ".git", marker);
}

/** The error safeCommit throws, as text, or "committed". */
function refusal(run: () => unknown): string {
    try {
        run();
    } catch (error) {
        return String(error);
    }
    return "committed";
}

describe("bin/toli commit when the branch moves while committing", () => {
    test("a branch moved back (a hook rewinding it) is refused, not retried onto, and left where it was found", () => {
        // The checked-out branch, then `--branch <b>` the checkout is not on: the same compare-and-swap moves both.
        for (const onto of [undefined, "side"]) {
            const dir = repo({ "a.txt": "a\n", "b.txt": "b\n" });
            const branch = onto ?? "main";
            writeFileSync(join(dir, "b.txt"), "b second\n");
            const dropped = safeCommit({ dir, paths: ["b.txt"], message: "Second" }).sha;
            if (onto !== undefined) git(dir, ["branch", onto]);
            const marker = onceHook(
                dir,
                "rewound",
                `git update-ref refs/heads/${branch} refs/heads/${branch}~1 && git rev-parse refs/heads/${branch}`,
            );
            writeFileSync(join(dir, "a.txt"), "a mine\n");
            const request = { dir, paths: ["a.txt"], message: "Mine", ...(onto === undefined ? {} : { onto }) };
            const message = refusal(() => safeCommit(request));
            const rewound = readFileSync(marker, "utf8").trim();
            expect(message).toContain(`branch "${branch}" was moved back or rewritten while committing`);
            expect(message).toContain(dropped.slice(0, 12));
            expect(message).toContain(rewound.slice(0, 12));
            // toli never resets the branch: it stays where the hook put it, and nothing was committed anywhere.
            expect(git(dir, ["rev-parse", `refs/heads/${branch}`])).toBe(rewound);
            expect(git(dir, ["log", "--all", "--format=%s", "--grep=^Mine$"])).toBe("");
        }
    });

    test("a branch moved forward (a hook committing onto it, like another jawan) is still retried and lands", () => {
        const dir = repo({ "a.txt": "a\n", "b.txt": "b\n" });
        const marker = onceHook(
            dir,
            "forward",
            "git update-ref refs/heads/main \"$(git commit-tree 'main^{tree}' -p main -m other)\" && git rev-parse main",
        );
        writeFileSync(join(dir, "a.txt"), "a mine\n");
        const committed = safeCommit({ dir, paths: ["a.txt"], message: "Mine" });
        const other = readFileSync(marker, "utf8").trim();
        expect(committed.attempts).toBe(2);
        expect(committed.parent).toBe(other);
        expect(head(dir)).toBe(committed.sha);
        expect(git(dir, ["show", "HEAD:a.txt"])).toBe("a mine");
    });
});
