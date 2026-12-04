// `bin/toli workspace prune` never removes a task worktree holding unlanded work (T1218).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runRecord } from "./catch-up-fixture.ts";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

function coordinator(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    return box;
}

/** A worktree-per-task project with one queued ship task per title; returns the clone path. */
function project(box: Sandbox, ...titles: string[]): string {
    const dir = withProject(box, "app");
    box.ok(["project", "set", "app", "--workspace", "worktree-per-task"]);
    for (const title of titles) box.ok(["task", "add", "app", title]);
    return dir;
}

describe("workspace prune", () => {
    test("never removes unlanded work and has no --force; a clean, landed worktree still goes", () => {
        const box = coordinator();
        const clone = project(box, "Try idea", "Scratch", "Landed", "Ongoing");
        for (const id of ["T1", "T2", "T3", "T4"]) box.ok(["workspace", "prepare", id]);
        box.ok(["task", "start", "T4"]);
        const holder = join(box.root, "projects", ".worktrees", "app");
        writeFileSync(join(holder, "T1", "idea.txt"), "idea\n");
        box.ok(["commit", "app", "--task", "T1", "-m", "idea", "--", "idea.txt"]);
        writeFileSync(join(holder, "T2", "scratch.txt"), "scratch\n");
        box.ok(["task", "drop", "T1"]);
        box.ok(["task", "drop", "T2"]);
        box.ok(["task", "done", "T3"]);

        const forced = box.toli(["workspace", "prune", "--force"]);
        expect(forced.code).toBe(1);
        expect(forced.stderr).toContain("--force");
        expect(existsSync(join(holder, "T1", "idea.txt"))).toBe(true);

        const pruned = box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept: projects/.worktrees/app/T1: 1 unlanded commit / 0 dirty files");
        expect(pruned).toContain("kept: projects/.worktrees/app/T2: 0 unlanded commits / 1 dirty file");
        expect(pruned).toMatch(
            /removed\tapp\/T3\tlanded on main\tbranch toli\/m1\/T3-landed deleted \(was [0-9a-f]{12}\)/,
        );
        expect(pruned).toContain("kept\tapp/T4\ttask is active");
        expect(existsSync(join(holder, "T1", "idea.txt"))).toBe(true);
        expect(existsSync(join(holder, "T2", "scratch.txt"))).toBe(true);
        expect(existsSync(join(holder, "T3"))).toBe(false);
        expect(box.git(clone, ["branch", "--list", "toli/m1/T1-try-idea"])).toContain("toli/m1/T1-try-idea");
        expect(box.git(clone, ["branch", "--list", "toli/m1/T3-landed"])).toBe("");
        expect(JSON.parse(box.ok(["workspace", "prune", "--json"]))).toContainEqual([
            "kept",
            "app/T1",
            "projects/.worktrees/app/T1: 1 unlanded commit / 0 dirty files",
        ]);
    }, 60_000);

    test("removes a finished, clean worktree whose commits are on an origin branch; unpushed or dirty ones stay", () => {
        const box = coordinator();
        const clone = project(box, "Pushed", "Local only", "Pushed then edited");
        for (const id of ["T1", "T2", "T3"]) box.ok(["workspace", "prepare", id]);
        const holder = join(box.root, "projects", ".worktrees", "app");
        for (const id of ["T1", "T2", "T3"]) {
            writeFileSync(join(holder, id, `${id}.txt`), `${id}\n`);
            box.ok(["commit", "app", "--task", id, "-m", id, "--", `${id}.txt`]);
        }
        box.git(join(holder, "T1"), ["push", "--quiet", "origin", "toli/m1/T1-pushed"]);
        box.git(join(holder, "T3"), ["push", "--quiet", "origin", "toli/m1/T3-pushed-then-edited"]);
        // Pushed from elsewhere: this clone has no tracking ref yet, so prune must look at origin itself.
        box.git(clone, ["update-ref", "-d", "refs/remotes/origin/toli/m1/T1-pushed"]);
        writeFileSync(join(holder, "T3", "wip.txt"), "wip\n");
        for (const id of ["T1", "T2", "T3"]) box.ok(["task", "done", id]);

        const pruned = box.ok(["workspace", "prune"]);
        expect(pruned).toContain("removed\tapp/T1\tpushed to origin\tbranch toli/m1/T1-pushed kept");
        expect(pruned).toContain("kept: projects/.worktrees/app/T2: 1 unlanded commit / 0 dirty files");
        expect(pruned).toContain("kept: projects/.worktrees/app/T3: 1 unlanded commit / 1 dirty file");
        expect(existsSync(join(holder, "T1"))).toBe(false);
        expect(existsSync(join(holder, "T2", "T2.txt"))).toBe(true);
        expect(existsSync(join(holder, "T3", "wip.txt"))).toBe(true);
        expect(box.git(clone, ["ls-remote", "origin", "toli/m1/T1-pushed"])).toContain("refs/heads/toli/m1/T1-pushed");
        expect(box.git(clone, ["branch", "--list", "toli/m1/T1-pushed"])).toContain("toli/m1/T1-pushed");
    }, 60_000);

    /** One task whose worktree has one commit pushed to its origin branch; returns the clone and worktree paths. */
    function pushedTask(box: Sandbox): { clone: string; worktree: string } {
        const clone = project(box, "Pushed");
        box.ok(["workspace", "prepare", "T1"]);
        const worktree = join(box.root, "projects", ".worktrees", "app", "T1");
        writeFileSync(join(worktree, "T1.txt"), "T1\n");
        box.ok(["commit", "app", "--task", "T1", "-m", "T1", "--", "T1.txt"]);
        box.git(worktree, ["push", "--quiet", "origin", "toli/m1/T1-pushed"]);
        return { clone, worktree };
    }

    test("keeps a pushed worktree when origin cannot be reached: a stale tracking ref is no proof", () => {
        const box = coordinator();
        const { clone, worktree } = pushedTask(box);
        box.ok(["task", "done", "T1"]);
        box.git(clone, ["remote", "set-url", "origin", join(box.root, "nonexistent")]);

        const pruned = box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept: projects/.worktrees/app/T1: 1 unlanded commit / 0 dirty files");
        expect(existsSync(join(worktree, "T1.txt"))).toBe(true);
        expect(box.git(clone, ["branch", "--list", "toli/m1/T1-pushed"])).toContain("toli/m1/T1-pushed");
    }, 60_000);

    test("keeps a pushed worktree whose branch was since deleted on origin", () => {
        const box = coordinator();
        const { clone, worktree } = pushedTask(box);
        box.ok(["task", "done", "T1"]);
        // Deleted on the forge by someone else: this clone's tracking ref still names the old tip.
        const origin = box.git(clone, ["remote", "get-url", "origin"]).trim();
        box.git(origin, ["update-ref", "-d", "refs/heads/toli/m1/T1-pushed"]);
        expect(box.git(clone, ["rev-parse", "--verify", "refs/remotes/origin/toli/m1/T1-pushed"])).not.toBe("");

        const pruned = box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept: projects/.worktrees/app/T1: 1 unlanded commit / 0 dirty files");
        expect(existsSync(join(worktree, "T1.txt"))).toBe(true);
        expect(box.git(clone, ["branch", "--list", "toli/m1/T1-pushed"])).toContain("toli/m1/T1-pushed");
    }, 60_000);

    test("keeps an active task's worktree even when its branch is pushed", () => {
        const box = coordinator();
        const { clone, worktree } = pushedTask(box);
        box.ok(["task", "start", "T1"]);

        const pruned = box.ok(["workspace", "prune"]);
        expect(pruned).toContain("kept\tapp/T1\ttask is active");
        expect(existsSync(join(worktree, "T1.txt"))).toBe(true);
        expect(box.git(clone, ["branch", "--list", "toli/m1/T1-pushed"])).toContain("toli/m1/T1-pushed");
    }, 60_000);

    test("keeps a landed worktree while its task is open or a jawan still works on it, with or without --project", () => {
        const box = coordinator();
        project(box, "Done", "Spawned", "Queued run", "Native", "Active", "Held", "Queued");
        for (const id of ["T1", "T2", "T3", "T4", "T5", "T6", "T7"]) box.ok(["workspace", "prepare", id]);
        // Each a done task whose jawan still works: a jawan may mark its task done before it stops.
        for (const id of ["T1", "T2", "T3"]) box.ok(["task", "done", id]);
        runRecord(box, "j-20261204-080000-aaaa", { task: "T2", project: "app" });
        runRecord(box, "j-20261204-080000-bbbb", {
            task: "T3",
            project: "app",
            status: "queued",
            supervisorPid: null,
            pid: null,
        });
        box.ok(["task", "start", "T4", "--agent", "T4Agent"]);
        box.ok(["task", "done", "T4"]);
        mkdirSync(join(box.root, "state", "agents"), { recursive: true });
        writeFileSync(
            join(box.root, "state", "agents", "T4Agent.json"),
            JSON.stringify({ pid: process.pid, at: new Date().toISOString() }),
        );
        box.ok(["task", "start", "T5"]);
        box.ok(["task", "start", "T6"]);
        box.ok([
            "task",
            "hold",
            "T6",
            "--question",
            "Which way?",
            "--option",
            "left => go left",
            "--option",
            "right => go right",
        ]);
        const holder = join(box.root, "projects", ".worktrees", "app");
        const kept = [
            "kept\tapp/T2\tjawan run j-20261204-080000-aaaa is running",
            "kept\tapp/T3\tjawan run j-20261204-080000-bbbb is queued",
            "kept\tapp/T4\tjawan T4Agent still runs",
            "kept\tapp/T5\ttask is active",
            "kept\tapp/T6\ttask is held",
            "kept\tapp/T7\ttask is queued",
        ];

        for (const args of [["--dry-run"], ["--dry-run", "--project", "app"]]) {
            const dry = box.ok(["workspace", "prune", ...args]);
            expect(dry).toMatch(/would remove\tapp\/T1\tlanded on main/);
            for (const line of kept) expect(dry).toContain(line);
            for (const id of ["T2", "T3", "T4", "T5", "T6", "T7"])
                expect(dry).not.toContain(`would remove\tapp/${id}\t`);
        }

        const pruned = box.ok(["workspace", "prune"]);
        expect(pruned).toMatch(/removed\tapp\/T1\tlanded on main/);
        for (const line of kept) expect(pruned).toContain(line);
        expect(existsSync(join(holder, "T1"))).toBe(false);
        for (const id of ["T2", "T3", "T4", "T5", "T6", "T7"]) expect(existsSync(join(holder, id))).toBe(true);
    }, 60_000);
});
