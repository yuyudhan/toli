// The landing guard's read-only git reads (src/fleet/landing-local.ts): which commits of a branch or task are not yet
// in a project's integration branch. A commit counts as landed when the integration branch holds it, a commit with
// the same patch (what `git cherry` compares), or its subject as a line of any integration commit message (a squash
// merge lists them); a branch also counts as landed when its tip sha or its ticket key (`ABC-123`) appears in the
// integration log. Nothing here fetches, writes a ref or touches a working tree.
import { git } from "../core/git.ts";
import { run } from "../core/util.ts";

/** A ticket key as trackers write it: an upper-case project key, a dash and a number (`ABC-123`). */
const TICKET_KEY = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/;
/** A branch's last path segment that starts with a ticket key in lower case (`abc-123-fix-login`). */
const BRANCH_KEY = /^([a-z][a-z0-9]{1,9}-\d+)(?:\b|_)/;
/** A task id anywhere in a branch name (`scratch/T14-x`): such a branch is chased whatever the patterns say. */
const TASK_IN_BRANCH = /(?<![A-Za-z0-9])T\d+(?![0-9])/;
/** How far before the oldest commit in question the integration branch's patches are read. */
const PATCH_WINDOW_SECONDS = 86_400;

/** Why a branch or commit counts as landed, or null when it does not. */
export type Landed = string | null;

/** A branch's commits the integration branch does not hold, after the landing heuristics. */
export type BranchVerdict = { commits: number; landed: Landed };

type CommitInfo = { time: number; subject: string };

/** `git <args>` in `dir`; its stdout, or null when git failed. */
function gitText(dir: string, args: string[], stdin?: string): string | null {
    const result = git(dir, args, stdin);
    return result.code === 0 ? result.stdout : null;
}

/** `git patch-id --stable` over a `commit <sha>` headed patch stream: patch id by commit sha. */
function patchIds(dir: string, patches: string): Map<string, string> {
    const ids = new Map<string, string>();
    if (patches.trim() === "") return ids;
    const result = run(["git", "-C", dir, "patch-id", "--stable"], { stdin: patches });
    if (result.code !== 0) return ids;
    for (const line of result.stdout.split("\n")) {
        const [id, sha] = line.split(" ");
        if (id && sha) ids.set(sha, id);
    }
    return ids;
}

/** A message line as a squash merge lists it: trimmed, without a leading `*` or `-` bullet. */
function messageLine(line: string): string {
    return line.trim().replace(/^[-*]\s+/, "");
}

/** The ticket key a branch is named for (its last segment's leading key), else the first one its subjects carry. */
export function ticketKey(branch: string | null, subjects: readonly string[]): string | null {
    const segment = branch?.split("/").pop() ?? "";
    const named = BRANCH_KEY.exec(segment)?.[1];
    if (named !== undefined) return named.toUpperCase();
    for (const subject of subjects) {
        const key = TICKET_KEY.exec(subject)?.[0];
        if (key !== undefined) return key;
    }
    return null;
}

/**
 * One project's integration branch, read lazily: its message lines and text once, the patch ids of its commits only
 * when a commit's subject alone does not settle it.
 */
export class IntegrationLog {
    readonly dir: string;
    readonly ref: string;
    private lines: Set<string> | null = null;
    private text = "";
    private patches: Set<string> | null = null;
    private patchesSince = Number.POSITIVE_INFINITY;
    private readonly info = new Map<string, CommitInfo>();
    private readonly ids = new Map<string, string | null>();

    constructor(dir: string, ref: string) {
        this.dir = dir;
        this.ref = ref;
    }

    /** Whether the integration ref exists in the clone. */
    exists(): boolean {
        return gitText(this.dir, ["rev-parse", "--verify", "--quiet", `${this.ref}^{commit}`]) !== null;
    }

    private messages(): Set<string> {
        if (this.lines === null) {
            const log = gitText(this.dir, ["log", "--format=%H%n%B", this.ref]) ?? "";
            this.text = log.toLowerCase();
            this.lines = new Set(
                log
                    .split("\n")
                    .map(messageLine)
                    .filter((line) => line !== ""),
            );
        }
        return this.lines;
    }

    /** Whether `needle` (a sha or ticket key) appears anywhere in the integration log, in any case. */
    mentions(needle: string): boolean {
        this.messages();
        return needle !== "" && this.text.includes(needle.toLowerCase());
    }

    /** Commit time and subject of each of `shas`, read once per commit. */
    commits(shas: readonly string[]): Map<string, CommitInfo> {
        const missing = shas.filter((sha) => !this.info.has(sha));
        if (missing.length > 0) {
            const out =
                gitText(
                    this.dir,
                    ["log", "--no-walk=unsorted", "--stdin", "--format=%H%x09%ct%x09%s"],
                    missing.join("\n"),
                ) ?? "";
            for (const line of out.split("\n")) {
                const [sha, time, ...subject] = line.split("\t");
                if (sha && time) this.info.set(sha, { time: Number(time), subject: subject.join("\t") });
            }
        }
        return new Map(
            shas.flatMap((sha) => {
                const entry = this.info.get(sha);
                return entry === undefined ? [] : [[sha, entry] as const];
            }),
        );
    }

    /** The patch id of each of `shas` (null for a commit with an empty diff), read once per commit. */
    private patchIdsOf(shas: readonly string[]): Map<string, string | null> {
        const missing = shas.filter((sha) => !this.ids.has(sha));
        if (missing.length > 0) {
            const stream = gitText(
                this.dir,
                ["log", "--no-walk=unsorted", "--stdin", "-p", "--format=commit %H"],
                missing.join("\n"),
            );
            const found = patchIds(this.dir, stream ?? "");
            for (const sha of missing) this.ids.set(sha, found.get(sha) ?? null);
        }
        return new Map(shas.map((sha) => [sha, this.ids.get(sha) ?? null]));
    }

    /** The integration branch's patch ids, from `since` (unix seconds) on; widened when an older commit asks. */
    private integrationPatches(since: number): Set<string> {
        if (this.patches === null || since < this.patchesSince) {
            const stream = gitText(this.dir, [
                "log",
                "-p",
                "--no-merges",
                "--format=commit %H",
                `--since=${since}`,
                this.ref,
            ]);
            this.patches = new Set(patchIds(this.dir, stream ?? "").values());
            this.patchesSince = since;
        }
        return this.patches;
    }

    /** Which of `shas` (commits the integration branch does not hold by ancestry) have no equivalent in it. */
    unequal(shas: readonly string[]): string[] {
        const lines = this.messages();
        const info = this.commits(shas);
        const open = shas.filter((sha) => !lines.has(messageLine(info.get(sha)?.subject ?? "")));
        if (open.length === 0) return [];
        const since = Math.min(...open.map((sha) => info.get(sha)?.time ?? 0)) - PATCH_WINDOW_SECONDS;
        const theirs = this.integrationPatches(Math.max(0, since));
        const mine = this.patchIdsOf(open);
        return open.filter((sha) => {
            const id = mine.get(sha);
            return id !== null && id !== undefined && !theirs.has(id);
        });
    }

    /** Whether the integration branch holds `sha` by ancestry. */
    holds(sha: string): boolean {
        return git(this.dir, ["merge-base", "--is-ancestor", sha, this.ref]).code === 0;
    }

    /**
     * Whether `shas`, the non-merge commits of a branch or task not held by ancestry, landed some other way, and how
     * many did not. `tip` and `branch` add the tip-sha and ticket-key rules.
     */
    verdict(shas: readonly string[], tip: string, branch: string | null): BranchVerdict {
        if (shas.length === 0) return { commits: 0, landed: "in the integration branch" };
        const open = this.unequal(shas);
        if (open.length === 0)
            return { commits: 0, landed: "every commit's patch or subject is in the integration branch" };
        if (this.mentions(tip)) return { commits: 0, landed: "its tip sha is in the integration log" };
        const info = this.commits(shas);
        const key = ticketKey(
            branch,
            shas.map((sha) => info.get(sha)?.subject ?? ""),
        );
        if (key !== null && this.mentions(key))
            return { commits: 0, landed: `its ticket ${key} is in the integration log` };
        return { commits: open.length, landed: null };
    }
}

/**
 * The commits reachable from `tips` but not from `ref`, with their parents (one `git rev-list --parents` call); a
 * commit outside the map is in `ref`.
 */
export function commitGraph(dir: string, tips: readonly string[], ref: string): Map<string, string[]> {
    const graph = new Map<string, string[]>();
    if (tips.length === 0) return graph;
    const out = gitText(dir, ["rev-list", "--parents", "--stdin"], [...tips, `^${ref}`].join("\n")) ?? "";
    for (const line of out.split("\n")) {
        const [sha, ...parents] = line.split(" ").filter(Boolean);
        if (sha) graph.set(sha, parents);
    }
    return graph;
}

/** The non-merge commits of `graph` reachable from `tip`, newest first. */
export function branchCommits(graph: ReadonlyMap<string, readonly string[]>, tip: string): string[] {
    const seen = new Set<string>();
    const order: string[] = [];
    const stack = [tip];
    for (let sha = stack.pop(); sha !== undefined; sha = stack.pop()) {
        const parents = graph.get(sha);
        if (parents === undefined || seen.has(sha)) continue;
        seen.add(sha);
        if (parents.length <= 1) order.push(sha);
        stack.push(...parents);
    }
    return order;
}

/** The integration ref in a project's clone: origin's copy of its integration branch. */
export function integrationRef(branch: string): string {
    return `refs/remotes/origin/${branch}`;
}

const FETCH_TIMEOUT_MS = 120_000;

/** `git fetch origin` in a clone (it only reads the remote); why it failed, or null. */
export function fetchOrigin(dir: string): string | null {
    const result = run(["git", "-C", dir, "fetch", "--quiet", "--no-tags", "origin"], { timeoutMs: FETCH_TIMEOUT_MS });
    if (result.timedOut) return `fetch took over ${FETCH_TIMEOUT_MS / 1000}s`;
    return result.code === 0 ? null : (result.stderr.trim().split("\n")[0] ?? `exit ${result.code}`);
}

/**
 * A branch pattern as a regular expression: `*` matches anything (slashes too), `<project>` the project's name and
 * `<machine>` one path segment.
 */
export function branchPattern(pattern: string, project: string): RegExp {
    const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const source = pattern
        .split(/(<project>|<machine>|\*)/)
        .map((part) => {
            if (part === "<project>") return literal(project);
            if (part === "<machine>") return "[^/]+";
            return part === "*" ? ".*" : literal(part);
        })
        .join("");
    return new RegExp(`^${source}$`);
}

/** A remote branch with commits its project's integration branch lacks: its tip, push time and open commit count. */
export type RemoteBranch = { name: string; tip: string; pushedAt: string; commits: number };

/**
 * origin's branches in `dir` that match `patterns` or name a task id and hold commits the integration branch lacks
 * (after the landing heuristics), and how many such branches count as landed though git does not see them merged.
 */
export function remoteBranches(
    dir: string,
    project: string,
    integration: string,
    patterns: readonly string[],
): { branches: RemoteBranch[]; landed: number } {
    const ref = integrationRef(integration);
    const matchers = patterns.map((pattern) => branchPattern(pattern, project));
    const format = "--format=%(refname:strip=3)%09%(objectname)%09%(committerdate:unix)";
    const listed = gitText(dir, ["for-each-ref", `--no-merged=${ref}`, format, "refs/remotes/origin"]) ?? "";
    const candidates = listed
        .split("\n")
        .map((line) => line.split("\t"))
        .flatMap(([name, tip, time]) =>
            name &&
            tip &&
            time &&
            name !== integration &&
            name !== "HEAD" &&
            (TASK_IN_BRANCH.test(name) || matchers.some((m) => m.test(name)))
                ? [{ name, tip, time: Number(time) }]
                : [],
        );
    const log = new IntegrationLog(dir, ref);
    const graph = commitGraph(
        dir,
        candidates.map((branch) => branch.tip),
        ref,
    );
    const commits = new Map(candidates.map((branch) => [branch.tip, branchCommits(graph, branch.tip)]));
    // One read of every commit's subject and patch for all branches, instead of one per branch.
    log.unequal([...new Set([...commits.values()].flat())]);
    const branches: RemoteBranch[] = [];
    let landed = 0;
    for (const branch of candidates) {
        const verdict = log.verdict(commits.get(branch.tip) ?? [], branch.tip, branch.name);
        if (verdict.landed !== null) landed++;
        else
            branches.push({
                name: branch.name,
                tip: branch.tip,
                pushedAt: new Date(branch.time * 1000).toISOString(),
                commits: verdict.commits,
            });
    }
    return { branches, landed };
}
