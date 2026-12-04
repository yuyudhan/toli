// The project's own git hooks as `bin/toli commit` (src/projects/commit.ts) runs them on its private index:
// pre-commit on exactly the commit being made, then commit-msg on its message, both in that commit's own tree.
import {
    accessSync,
    constants,
    existsSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { machineSettings } from "../core/config.ts";
import { git, gitOk } from "../core/git.ts";
import { run, ToliError } from "../core/util.ts";
import { type GroupResult, runGroupSync } from "../jawans/group-run.ts";
import { type Attempt, tail } from "./commit-checks.ts";
import { type HookTimeout, loadProjects } from "./projects.ts";

/** A commit hook's limit when neither the project nor config/machine.json sets one. */
export const DEFAULT_HOOK_TIMEOUT_SECONDS = 300;
const MACHINE_SETTING = "capacity.commitHookTimeoutSeconds in config/machine.json";

/**
 * How long each commit hook may run before it is stopped: `seconds` (null: no limit), the registered `project` it was
 * resolved for (null: none), and `source`, the setting it came from, named when a hook runs past it.
 */
export type HookLimit = { seconds: number | null; project: string | null; source: string };

export const DEFAULT_HOOK_LIMIT: HookLimit = {
    seconds: DEFAULT_HOOK_TIMEOUT_SECONDS,
    project: null,
    source: "the default",
};

/** Whether `value` is a stored limit: a positive whole number of seconds, or `none`. */
function isHookTimeout(value: unknown): value is HookTimeout {
    return value === "none" || (typeof value === "number" && Number.isInteger(value) && value > 0);
}

/** `project set --hook-timeout`: seconds or `none` to store, `default` (null) to clear back to the machine's default. */
export function parseHookTimeout(value: string | undefined): HookTimeout | null | undefined {
    if (value === undefined) return undefined;
    if (value === "default") return null;
    const parsed = value === "none" ? value : /^\d+$/.test(value) ? Number(value) : Number.NaN;
    if (!isHookTimeout(parsed))
        throw new ToliError(
            `--hook-timeout must be a positive whole number of seconds, none (no limit) or default, got "${value}"`,
        );
    return parsed;
}

/**
 * The commit-hook limit for `name`: the registered project's `hookTimeoutSeconds` (`project set --hook-timeout`), else
 * this machine's capacity.commitHookTimeoutSeconds, else DEFAULT_HOOK_TIMEOUT_SECONDS.
 */
export function hookLimit(name: string): HookLimit {
    const project = loadProjects().find((entry) => entry.name === name);
    const registered = project === undefined ? null : name;
    const own = project?.hookTimeoutSeconds;
    if (own !== undefined)
        return {
            seconds: own === "none" ? null : own,
            project: registered,
            source: `bin/toli project set ${name} --hook-timeout ${own}`,
        };
    const machine = machineSettings().capacity?.commitHookTimeoutSeconds;
    if (machine === undefined) return { ...DEFAULT_HOOK_LIMIT, project: registered };
    if (!isHookTimeout(machine))
        throw new ToliError(
            "config/machine.json capacity.commitHookTimeoutSeconds must be a positive whole number of seconds or none",
        );
    return { seconds: machine === "none" ? null : machine, project: registered, source: MACHINE_SETTING };
}

/** `run` options' timeout for `limit`. */
function timeout(limit: HookLimit): { timeoutMs?: number } {
    return limit.seconds === null ? {} : { timeoutMs: limit.seconds * 1000 };
}

/**
 * The refusal for a hook stopped at `limit` with its whole process group (src/jawans/group-run.ts), naming the
 * settings that give it longer.
 */
function timedOut(kind: string, hook: string, limit: HookLimit, result: GroupResult): ToliError {
    const project =
        limit.project === null ? "" : `bin/toli project set ${limit.project} --hook-timeout <seconds|none>, or `;
    const survivors = result.survivors.length === 0 ? "" : ` (pid ${result.survivors.join(", ")} outlived SIGKILL)`;
    return new ToliError(
        `refusing: the ${kind} hook ${hook} ran past its ${limit.seconds} s limit (${limit.source}) and was stopped ` +
            `with its whole process group, every process it started${survivors}; nothing was committed. To give it ` +
            `longer or no limit, set ${project}for every project on this machine ${MACHINE_SETTING} (seconds or ` +
            `"none"), then commit again:\n${tail(`${result.stdout}${result.stderr}`)}`,
    );
}

/** Whether `path` is executable, as git checks a hook before running it. */
function executable(path: string): boolean {
    try {
        accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
}

/** The hook `name` as git resolves it (core.hooksPath honoured), absolute. */
function hookPath(attempt: Attempt, name: string): string {
    return gitOk(attempt.dir, ["rev-parse", "--path-format=absolute", "--git-path", `hooks/${name}`]);
}

/**
 * Link the checkout's ignored `entry` (a path git lists relative to `root`, a directory ending in `/`) into the staged
 * `tree` at the same place, so a hook finds a nested package's node_modules or a virtualenv as under `git commit`.
 * Missing parent directories are created; an entry the tree already has, or one under a link (into the checkout,
 * where creating anything would touch the shared working tree), is left alone. Returns the linked path, or null.
 */
function linkIgnored(root: string, tree: string, entry: string): string | null {
    const name = entry.replace(/\/$/, "");
    if (name === "") return null;
    const parts = name.split("/");
    let parent = tree;
    for (const part of parts.slice(0, -1)) {
        parent = join(parent, part);
        const stat = lstatSync(parent, { throwIfNoEntry: false });
        if (stat === undefined) mkdirSync(parent);
        else if (!stat.isDirectory()) return null;
    }
    const target = join(tree, name);
    if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) return null;
    symlinkSync(join(root, name), target);
    return name;
}

/**
 * The installed dependency folders (`node_modules`, at any depth) of the repository's main checkout, when `root` is a
 * linked worktree of it: a task worktree toli makes has none until something installs them, and a hook that lints
 * needs its tools. Returns the main checkout and its folders as git lists them (a path ending in `/`); empty when `root`
 * is the main checkout, or the main checkout has none.
 */
function mainDependencies(attempt: Attempt, root: string): { main: string; entries: string[] } {
    const common = git(attempt.dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    const main = common.code === 0 && basename(common.stdout.trim()) === ".git" ? dirname(common.stdout.trim()) : null;
    if (main === null || main === root) return { main: root, entries: [] };
    const ignored = git(main, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
    const entries = ignored.code === 0 ? ignored.stdout.split("\0") : [];
    return { main, entries: entries.filter((entry) => basename(entry.replace(/\/$/, "")) === "node_modules") };
}

/** `name` as a gitignore pattern matching exactly that path from the top: anchored, special characters escaped. */
function excludePattern(name: string): string {
    return `/${name.replace(/[\\*?[\]!# ]/g, "\\$&")}`;
}

/** The user's own excludes file as git resolves it: core.excludesFile, else $XDG_CONFIG_HOME/git/ignore. */
function userExcludes(attempt: Attempt): string {
    const configured = attempt.git(["config", "--path", "core.excludesFile"]);
    if (configured.code === 0 && configured.stdout.trim() !== "") return configured.stdout.trim();
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "ignore");
}

/**
 * Keep the `linked` paths out of git's untracked files in the staged tree. A link to an ignored directory is a symlink,
 * which a directory-only pattern (`node_modules/`) does not match, so git would list it as untracked and a hook that
 * reads untracked files (pretty-quick) would trip over it. The tree's git directory shares `info/exclude` with the
 * checkout, so the paths go in a scratch excludes file after the user's own, made core.excludesFile through
 * GIT_CONFIG_COUNT (after any entries the caller's environment already sets). Returns that environment.
 */
function excludeLinked(attempt: Attempt, linked: string[]): Record<string, string> {
    if (linked.length === 0) return {};
    const own = userExcludes(attempt);
    const base = existsSync(own) ? readFileSync(own, "utf8").replace(/\n?$/, "\n") : "";
    const file = attempt.file("exclude");
    writeFileSync(file, `${base}${linked.map(excludePattern).join("\n")}\n`);
    const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10);
    const index = Number.isNaN(count) ? 0 : count;
    return {
        GIT_CONFIG_COUNT: String(index + 1),
        [`GIT_CONFIG_KEY_${index}`]: "core.excludesFile",
        [`GIT_CONFIG_VALUE_${index}`]: file,
    };
}

/** Where a commit's hooks run: the commit's own `tree` (see stagedSite), the checkout's top level, and git's env there. */
type HookSite = { root: string; tree: string; env: Record<string, string> };

/** Each attempt's HookSite, set up by the first hook that runs: the links it makes into the tree exist only once. */
const sites = new WeakMap<Attempt, HookSite>();

/**
 * The staged tree a hook runs in: the private index's files written out (Attempt.staged), made a linked repository of
 * its own (Attempt.linkStaged: HEAD the commit's `parent`, on `branch` when that is its tip, objects the checkout's,
 * index the private one), so `git diff --cached` lists only the named paths against the commit's own parent, even
 * with the checkout on another branch (`--branch`, `--from`), and every file a hook reads is the committed version,
 * even for a hook that unsets GIT_DIR, GIT_WORK_TREE and GIT_INDEX_FILE: other jawans' staged or half-edited files in
 * the shared checkout can neither fail nor pass it. The checkout's ignored entries at any depth (node_modules of a
 * nested package, a virtualenv, target) are linked in so its tools resolve, and excluded so git never lists them as
 * untracked there.
 */
function stagedSite(attempt: Attempt, parent: string, branch: string | null): HookSite {
    const known = sites.get(attempt);
    if (known !== undefined) return known;
    const root = gitOk(attempt.dir, ["rev-parse", "--show-toplevel"]);
    const tree = attempt.staged();
    const ignored = attempt.git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]);
    const linked: string[] = [];
    for (const entry of ignored.code === 0 ? ignored.stdout.split("\0") : []) {
        const name = linkIgnored(root, tree, entry);
        if (name !== null) linked.push(name);
    }
    // A linked worktree with no node_modules of its own uses the main checkout's, as its lint tools resolve there.
    const dependencies = mainDependencies(attempt, root);
    for (const entry of dependencies.entries) {
        const name = linkIgnored(dependencies.main, tree, entry);
        if (name !== null) linked.push(name);
    }
    const env = {
        ...excludeLinked(attempt, linked),
        GIT_DIR: attempt.linkStaged(parent, branch),
        GIT_WORK_TREE: tree,
        GIT_INDEX_FILE: attempt.index,
    };
    const site = { root, tree, env };
    sites.set(attempt, site);
    return site;
}

/**
 * The hook `name` to run in the staged tree of the commit on `parent` and the name to report it by: the committed copy
 * when the hook is a tracked file that is executable there, else the checkout's. Null for a missing or non-executable
 * hook, which git skips.
 */
function stagedHook(
    attempt: Attempt,
    name: string,
    parent: string,
    branch: string | null,
): { site: HookSite; program: string; shown: string } | null {
    const hook = hookPath(attempt, name);
    if (!executable(hook)) return null;
    const site = stagedSite(attempt, parent, branch);
    const rel = relative(site.root, hook);
    const inside = !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
    const program = inside && executable(join(site.tree, rel)) ? join(site.tree, rel) : hook;
    return { site, program, shown: inside ? rel : hook };
}

/**
 * Run the repo's pre-commit hook on exactly the commit being made on `parent`, in its staged tree (stagedSite), and
 * refuse when it exits non-zero or changes what is committed. A hook file that is tracked runs as committed. A hook
 * that reformats or re-stages a file is refused rather than followed: the commit would then differ from the working
 * tree. A missing or non-executable hook is skipped, as git skips it. The hook runs in a process group of its own; one
 * still running at `limit` is stopped with everything it started and the commit refused.
 */
export function preCommitHook(attempt: Attempt, limit: HookLimit, parent: string, branch: string | null): void {
    const found = stagedHook(attempt, "pre-commit", parent, branch);
    if (found === null) return;
    const { site, program, shown } = found;
    const before = attempt.gitOk(["write-tree"]);
    const result = runGroupSync([program], { cwd: site.tree, env: site.env, ...timeout(limit) });
    const output = tail(`${result.stdout}${result.stderr}`);
    if (result.timedOut) throw timedOut("pre-commit", shown, limit, result);
    if (result.code !== 0)
        throw new ToliError(
            `refusing: the pre-commit hook ${shown} failed on the staged set; nothing was committed. Fix what it reports, then commit again:\n${output}`,
        );
    const changed = run(["git", "diff", "--name-only", "-z", "--no-renames", before], {
        cwd: site.tree,
        env: site.env,
    });
    if (changed.code !== 0)
        throw new ToliError(`git diff after the pre-commit hook failed: ${(changed.stderr || changed.stdout).trim()}`);
    const files = changed.stdout.split("\0").filter((file) => file !== "");
    if (attempt.gitOk(["write-tree"]) !== before || files.length > 0)
        throw new ToliError(
            `refusing: the pre-commit hook ${shown} changed ${files.join(", ") || "the staged set"} (a formatter?); nothing was committed. Run the project's formatter on those files, then commit again:\n${output}`,
        );
}

/**
 * Run the repo's commit-msg hook on `message` and return the message as the hook left it; refuse when the hook exits
 * non-zero. It runs where pre-commit does, in the staged tree of the commit being made on `parent` (stagedSite), so a
 * hook that reads a file or the staged set judges that commit, never the checkout's working tree or branch: a
 * `--from <base>` commit is judged on <base> plus its change. A tracked hook file runs as committed. A missing or
 * non-executable hook is skipped, as git skips it. The hook runs in a process group of its own; one still running at
 * `limit` is stopped with everything it started and the commit refused.
 */
export function commitMsgHook(
    attempt: Attempt,
    message: string,
    limit: HookLimit,
    parent: string,
    branch: string | null,
): string {
    const found = stagedHook(attempt, "commit-msg", parent, branch);
    if (found === null) return message;
    const { site, program, shown } = found;
    const file = attempt.file("COMMIT_EDITMSG");
    writeFileSync(file, `${message}\n`);
    const result = runGroupSync([program, file], {
        cwd: site.tree,
        env: { ...site.env, GIT_EDITOR: ":" },
        ...timeout(limit),
    });
    if (result.timedOut) throw timedOut("commit-msg", shown, limit, result);
    if (result.code !== 0)
        throw new ToliError(
            `refusing: the commit-msg hook ${shown} rejected the message; nothing was committed:\n${tail(`${result.stdout}${result.stderr}`)}`,
        );
    const edited = readFileSync(file, "utf8").replace(/\s+$/, "");
    if (edited === "") throw new ToliError(`refusing: the commit-msg hook ${shown} left the message empty`);
    return edited;
}
