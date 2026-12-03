// The landing guard's test fleet (tests/landing.test.ts, tests/landing-settled.test.ts): this machine (m1) with m2
// answering over a stub ssh, a project `alpha` cloned beside its origin, and real `bin/toli fleet check` runs.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ENV, fleet, remoteSnapshot } from "./fleet-fixture.ts";
import { type Sandbox, SSH_STUB_ARGS, withProject } from "./helpers.ts";

export const HOUR = 3_600_000;
/** When each test starts: commits get this machine's clock, so the check runs hours after it. */
export const later = (hours: number): string => new Date(Date.now() + hours * HOUR).toISOString();

export type Report = {
    dryRun: boolean;
    items: { ref: string; sha: string; status: string; to: string | null; owner: string | null; task: string | null }[];
    local: {
        branch: string | null;
        path: string;
        flagged: boolean;
        toldAt: string | null;
        rail: { id: string; since: string } | null;
    }[];
    dirty: { machine: string; path: string; files: number; flagged: boolean }[];
    files: { path: string; kind: string; detail: string }[];
    blind: { machine: string; known: string[] }[];
    actions: string[];
    lines: string[];
};

/** m2 answers `resources --json`, `fleet check --local --json` from `.m2-check.json`, and accepts delegations. */
export function landingFleet(): Sandbox {
    const box = fleet(remoteSnapshot("m2", { projects: ["alpha"] }));
    writeFileSync(
        join(box.root, ".m2-check.json"),
        JSON.stringify({ machine: "m2", stale: [], waiting: [], landing: null }),
    );
    box.stub(
        "ssh",
        [
            `printf '%s\\n' "$*" >> "${join(box.root, ".ssh.log")}"`,
            SSH_STUB_ARGS,
            'case "$host" in',
            `  host2) [ -f "${join(box.root, ".m2.down")}" ] && { echo 'ssh: connect to host host2 port 22: Connection refused' >&2; exit 255; }`,
            `         case "$cmd" in *"resources --json"*) cat "${join(box.root, ".m2.json")}" ;; *"fleet check --local --json"*) cat "${join(box.root, ".m2-check.json")}" ;;`,
            '           *"delegation receive"*) cat >/dev/null; echo "delegation-accepted m2/T7 created" ;; *) cat >/dev/null ;; esac ;;',
            "  *) echo 'ssh: connect to host host3 port 22: Connection refused' >&2; exit 255 ;;",
            "esac",
        ].join("\n"),
    );
    return box;
}

/** Commit `text` to `file` in `dir`; returns the new commit's sha. */
export function commit(box: Sandbox, dir: string, file: string, text: string, message: string): string {
    writeFileSync(join(dir, file), text);
    box.git(dir, ["add", file]);
    box.git(dir, ["commit", "-q", "-m", message]);
    return box.git(dir, ["rev-parse", "HEAD"]);
}

/** Push `branch` with one commit per change, off origin/main, leaving no local branch behind; returns its tip. */
export function pushBranch(box: Sandbox, clone: string, branch: string, changes: [string, string, string][]): string {
    box.git(clone, ["checkout", "-q", "-B", branch, "origin/main"]);
    let tip = "";
    for (const [file, text, message] of changes) tip = commit(box, clone, file, text, message);
    box.git(clone, ["push", "-q", "origin", branch]);
    box.git(clone, ["checkout", "-q", "main"]);
    box.git(clone, ["branch", "-q", "-D", branch]);
    return tip;
}

export function check(box: Sandbox, hours: number, extra: string[] = []): Report {
    const output = box.ok(["fleet", "check", "--json", ...extra], { env: ENV, now: later(hours) });
    return (JSON.parse(output) as { landing: Report }).landing;
}

export function inbox(box: Sandbox): string[] {
    const dir = join(box.root, "data", "inbox");
    return existsSync(dir) ? readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf8")) : [];
}

export function offers(box: Sandbox): string[] {
    return inbox(box).filter((item) => item.includes("landing offer:"));
}

/** Project `alpha` landing in `main` with this machine (m1) as its rail; returns the clone. */
export function alpha(box: Sandbox, extra: string[] = []): string {
    const clone = withProject(box, "alpha");
    box.ok(["project", "set", "alpha", "--integration-branch", "main", "--rail", "m1", ...extra]);
    return clone;
}

/** Task T1 done with a commit pushed only on a branch no pattern chases, so the guard verifies it; returns the sha. */
export function doneWork(box: Sandbox, clone: string): string {
    box.git(clone, ["checkout", "-q", "-b", "feature/hidden"]);
    const sha = commit(box, clone, "h.txt", "h\n", "Hidden work");
    box.git(clone, ["push", "-q", "origin", "feature/hidden"]);
    box.git(clone, ["checkout", "-q", "main"]);
    box.git(clone, ["branch", "-q", "-D", "feature/hidden"]);
    box.ok(["task", "add", "alpha", "hidden work"]);
    box.ok(["task", "done", "T1", "--commit", sha], { now: later(0) });
    return sha;
}

/** m2's task list as this machine last copied it (`task list --fleet`): its landing verify task T7 for `sha`. */
export function copyVerify(box: Sandbox, sha: string, status: "active" | "done", notes: string[]): void {
    const dir = join(box.root, "state", "fleet-tasks");
    mkdirSync(dir, { recursive: true });
    const task = {
        id: "T7",
        project: "alpha",
        title: `Verify (no branch)@${sha.slice(0, 9)} for main`,
        shape: "ship",
        verify: true,
        status,
        notes: ["delegated by m1", ...notes],
        delegatedBy: { machine: "m1", id: "m1-delegation", key: "k", at: later(5) },
        createdAt: later(5),
        updatedAt: later(6),
        ...(status === "done" ? { doneAt: later(6) } : {}),
    };
    writeFileSync(join(dir, "m2.json"), JSON.stringify({ machine: "m2", fetchedAt: later(6), tasks: [task] }));
}
