// `bin/toli push <p> --sha <commit> --to <branch>` (T1417): a box whose checkout is on a detached HEAD, or on a local
// branch that diverged from origin's, pushes one named commit to one named origin branch with no task worktree, on the
// user's word like any push, and logs it like a branch push.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

// Each test runs real bin/toli pushes; one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

const AT = "2026-12-02T09:00:00.000Z";
const WORD = "yes, push the verified tip";

/** Coordinator m1 with project `app` (no standing push grant) and its clone. */
function setup(): { box: Sandbox; dir: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    return { box, dir: withProject(box, "app") };
}

function commitFile(box: Sandbox, dir: string, name: string): string {
    writeFileSync(join(dir, name), `${name}\n`);
    box.git(dir, ["add", name]);
    box.git(dir, ["commit", "-m", `add ${name}`]);
    return box.git(dir, ["rev-parse", "HEAD"]);
}

function origin(box: Sandbox, dir: string, branch: string): string {
    return box.git(dir, ["ls-remote", "origin", `refs/heads/${branch}`]).split(/\s+/)[0] ?? "";
}

function pushes(box: Sandbox): { branch: string; old: string | null; new: string; by: string; word: string | null }[] {
    return JSON.parse(box.ok(["push-log", "list", "--json"]));
}

describe("push --sha --to", () => {
    test("from a detached HEAD: refused without the user's word, then pushed and logged with it", () => {
        const { box, dir } = setup();
        const seed = origin(box, dir, "main");
        const tip = commitFile(box, dir, "a.txt");
        box.git(dir, ["switch", "--detach", tip]);

        const bare = box.toli(["push", "app", "--sha", tip, "--to", "main"], { now: AT });
        expect(bare.code).toBe(1);
        expect(bare.stderr).toContain("refusing to push app: no --word");
        expect(origin(box, dir, "main")).toBe(seed);
        expect(pushes(box)).toEqual([]);

        const pushed = box.ok(["push", "app", "--sha", tip, "--to", "main", "--word", WORD], { now: AT });
        expect(pushed).toContain(`push log: ${AT} app main ${seed.slice(0, 9)}..${tip.slice(0, 9)}`);
        expect(origin(box, dir, "main")).toBe(tip);
        expect(pushes(box)).toEqual([
            expect.objectContaining({ branch: "main", old: seed, new: tip, by: "m1", word: WORD }),
        ]);
        expect(box.ok(["push", "app", "--sha", tip, "--to", "main", "--word", WORD])).toContain(
            "push log: nothing new on origin/main",
        );
        expect(pushes(box)).toHaveLength(1);
    });

    test("a commit that is not HEAD, from a diverged local branch, lands on the named branch only", () => {
        const { box, dir } = setup();
        const seed = origin(box, dir, "main");
        box.git(dir, ["switch", "-c", "verified"]);
        const tip = commitFile(box, dir, "verified.txt");
        box.git(dir, ["switch", "main"]);
        commitFile(box, dir, "diverged.txt");

        box.ok(["push", "app", "--sha", tip.slice(0, 12), "--to", "release-1", "--word", WORD], { now: AT });
        expect(origin(box, dir, "release-1")).toBe(tip);
        expect(origin(box, dir, "main")).toBe(seed);
        expect(origin(box, dir, "verified")).toBe("");
        expect(pushes(box)).toEqual([
            expect.objectContaining({ branch: "release-1", old: null, new: tip, word: WORD }),
        ]);
    });

    test("--sha and --to go together, and take no --branch", () => {
        const { box, dir } = setup();
        const tip = commitFile(box, dir, "a.txt");
        const alone = box.toli(["push", "app", "--to", "main", "--word", WORD]);
        expect(alone.code).toBe(1);
        expect(alone.stderr).toContain("push --sha <commit> and --to <branch> go together");
        const mixed = box.toli(["push", "app", "--sha", tip, "--to", "main", "--branch", "main", "--word", WORD]);
        expect(mixed.code).toBe(1);
        expect(mixed.stderr).toContain("it takes no --head, --tag or --branch");
        expect(pushes(box)).toEqual([]);
    });
});
