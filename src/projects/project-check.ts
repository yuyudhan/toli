// A project's declared build check (T3299): the one command that proves the project builds (`bin/toli project set <p>
// --check "<command>"`), such as `go build ./... && go vet ./... && go test ./...` or the shipped image's
// `docker build .`. It runs as a gate (src/forge/gate.ts): once per tree, sealed by this installation's gate runner,
// cached, so a pass on one tree is reused by every later step on the same files and a pass on other files never counts.
// `bin/toli project check <p>` runs it on the checkout's files as they are (filesTree), uncommitted changes included, before a
// commit; `bin/toli commit` lands only files a pass covered; `bin/toli push` runs it as a gate on HEAD's tree; and
// `bin/toli pr create` opens a PR/MR only on a HEAD whose tree it passed on. A project that declares none still
// commits and pushes, with a loud warning, and `project setup`, doctor and digest list it.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import { git, gitPaths, headSha, mergeHeads, treeSha } from "../core/git.ts";
import { printJson, ToliError, warn } from "../core/util.ts";
import { checkBase } from "../forge/check-base.ts";
import { runGate } from "../forge/gate.ts";
import {
    baseText,
    checkedMerge,
    type GateRecord,
    outcomeText,
    provenPass,
    readRecord,
    recipePasses,
    recordFile,
    short,
} from "../forge/gate-record.ts";
import { loadProjects } from "./projects.ts";
import { workDir } from "./workspace.ts";

/** How many of the check's latest passes a commit looks through for one covering its files. */
const COVERING_PASSES = 20;

/**
 * The build check project `name` declares: its command, null when it declares none, or undefined when no registered
 * project has that name (toli's own checkout, which `just check` guards; AGENTS.md).
 */
export function declaredCheck(name: string): string | null | undefined {
    const project = loadProjects().find((entry) => entry.name === name);
    return project === undefined ? undefined : (project.check ?? null);
}

/**
 * Warn, loudly, that `action` (a commit, a push, a PR) of project `name` goes ahead without a declared build check, so
 * with no proof that the project builds.
 */
export function warnNoCheck(name: string, action: string): void {
    warn(
        `toli: WARNING: ${name} declares no build check, so this ${action} goes ahead without proof that it builds; ` +
            `declare one: bin/toli project set ${name} --check "<command>" (bin/toli project setup ${name} suggests one)`,
    );
}

/** The command that runs the check for `project`, in the task's workspace when `task` names one. */
export function checkHint(project: string, task: string | undefined): string {
    return `bin/toli project check ${project}${task === undefined ? "" : ` --task ${task}`}`;
}

/** What a commit needs to run its check gate: the project, its declared command and how to run it. */
export type CommitCheck = { project: string; recipe: string; hint: string };

/**
 * The check `bin/toli commit` requires of a commit of project `name` (task `task`), a merge included: its declared one,
 * none for toli's own unregistered checkout or a commit the check does not apply to (`applies` false: a `--patch-out`
 * export), and none with a loud warning when it declares none.
 */
export function commitCheck(name: string, task: string | undefined, applies: boolean): CommitCheck | undefined {
    const recipe = applies ? declaredCheck(name) : undefined;
    if (recipe === null) warnNoCheck(name, "commit");
    return typeof recipe === "string" ? { project: name, recipe, hint: checkHint(name, task) } : undefined;
}

/**
 * The pass a commit lands on: `record`, a proven pass of the check on `record.tree`, and `others`, the paths where that
 * tree differs from the commit's (none: the commit's exact tree; else other uncommitted edits the checked files held).
 */
export type CheckCover = { record: GateRecord; others: string[] };

/**
 * The pass of `check` that covers a commit of `files` with tree `tree` in `dir`: a proven pass on exactly `tree`, else
 * the newest proven pass on a tree that holds every one of the commit's `files` exactly as the commit does (a shared
 * checkout's files, other jawans' uncommitted edits included, checked with this commit's files in it). Either against
 * the checkout's base now (checkBase: the commit lands on its HEAD, so a changed-only check saw the same range).
 * Refuses when none does (the check has not passed on these files, and a pass on other files does not count), and when
 * the check's command failed on exactly `tree`: no pass on other files covers a tree known to fail. `merge`: the
 * commit's merge of `ref` onto `parent`. One `adopted` from a `git merge` in progress lands only on a pass run during
 * that merge, at `parent` (checkedMerge): only such a run was told what the merge commit changes, a pass on the same
 * files before the merge started was not. One not started in the checkout has merged files the checkout never held to
 * check; the refusal says how to.
 */
export function requireCommitCheck(
    check: CommitCheck,
    dir: string,
    tree: string,
    files: string[],
    merge?: { ref: string; parent: string; adopted: boolean },
): CheckCover {
    const at = checkBase(check.project, dir);
    const heads = merge?.adopted === true ? mergeHeads(dir) : [];
    const scoped = (record: GateRecord): boolean =>
        merge === undefined || heads.length === 0 || checkedMerge(record, merge.parent, heads);
    const exact = readRecord(recordFile(check.project, tree, check.recipe));
    if (exact !== null && provenPass(exact, check.project, tree, check.recipe, at) && scoped(exact))
        return { record: exact, others: [] };
    if (exact !== null && exact.status === "failed" && exact.exitCode !== null && exact.exitCode !== 0)
        throw new ToliError(
            `refusing: ${check.project}'s declared check \`${check.recipe}\` failed on this commit's exact tree ` +
                `${short(tree)} (exit ${exact.exitCode}, log ${exact.log}): fix it, run ${check.hint} again, then commit`,
        );
    for (const record of recipePasses(check.project, check.recipe, at).slice(0, COVERING_PASSES)) {
        if (!scoped(record)) continue;
        // A tree git no longer has (pruned) covers nothing: any exit but 0 is no match.
        if (git(dir, ["diff", "--quiet", "--no-renames", tree, record.tree, "--", ...files]).code !== 0) continue;
        const others = gitPaths(dir, ["diff", "--name-only", "-z", "--no-renames", tree, record.tree]);
        return { record, others };
    }
    if (heads.length > 0)
        throw new ToliError(
            `refusing: ${check.project}'s declared check \`${check.recipe}\` has not passed on this merge ` +
                `(tree ${short(tree)}) while it was in progress: a pass on these files from before the merge started ` +
                "or at another HEAD was not told what the merge commit changes (TOLI_CHECK_BASE, TOLI_CHECK_MERGE); " +
                `run ${check.hint} now, with the merge in progress, then commit again`,
        );
    const merging =
        merge === undefined || merge.adopted
            ? ""
            : `; a merge is checked on its merged files: start it in the checkout (git merge --no-commit ${merge.ref}), ` +
              "resolve any conflicts, run the check, then commit with the same --merge";
    throw new ToliError(
        `refusing: ${check.project}'s declared check \`${check.recipe}\` has not passed on this commit's files ` +
            `(tree ${short(tree)}, ${baseText(at)}): run ${check.hint} in the checkout first (it runs once per tree of ` +
            `the checkout's files and base; a pass on other files does not count), then commit again${merging}`,
    );
}

/** The line `bin/toli commit` prints about the pass it landed on. */
export function coverText(cover: CheckCover): string {
    const { record, others } = cover;
    const where = `${record.recipe} passed`;
    if (others.length === 0)
        return `check: ${where} on this commit's exact tree ${short(record.tree)} (${record.endedAt}), log ${record.log}`;
    const shown = others.slice(0, 5).join(", ");
    const more = others.length > 5 ? ` and ${others.length - 5} more` : "";
    return (
        `toli: check: ${where} on the checkout's files (tree ${short(record.tree)}, ${record.endedAt}), which hold ` +
        `this commit's files exactly plus other uncommitted paths (${shown}${more}); the push gate checks this ` +
        "commit's own tree before it leaves this machine"
    );
}

/**
 * Refuse to open a PR/MR of `project` from `dir` unless its declared check passed on the tree of `rev` (HEAD, or the
 * named head branch's tip; the commit the PR shows); warn when it declares none.
 */
export function requireHeadCheck(project: string, dir: string, hint: string, rev = "HEAD"): void {
    const recipe = declaredCheck(project);
    if (recipe === undefined) return;
    if (recipe === null) {
        warnNoCheck(project, "pull request");
        return;
    }
    const sha = headSha(dir, rev);
    const tree = treeSha(dir, rev);
    const at = checkBase(project, dir, rev);
    if (provenPass(readRecord(recordFile(project, tree, recipe)), project, tree, recipe, at)) return;
    throw new ToliError(
        `refusing: ${project}'s declared check \`${recipe}\` has not passed on HEAD ${short(sha)} (tree ` +
            `${short(tree)}, ${baseText(at)}): run ${hint} with the checkout exactly at HEAD (bin/toli push runs it ` +
            "too), then open the pull request again",
    );
}

/** The package manager a Node repo's lock file names (npm without one). */
function nodeRunner(dir: string): string {
    if (existsSync(join(dir, "bun.lock")) || existsSync(join(dir, "bun.lockb"))) return "bun";
    if (existsSync(join(dir, "pnpm-lock.yaml"))) return "pnpm";
    if (existsSync(join(dir, "yarn.lock"))) return "yarn";
    return "npm";
}

/** npm's placeholder test script, which only fails. */
const NO_TEST = /no test specified/;

/** The build and test steps a package.json declares, run through the repo's package manager. */
function nodeSteps(dir: string): string[] {
    let scripts: Record<string, unknown> = {};
    try {
        const parsed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { scripts?: unknown };
        if (parsed.scripts !== null && typeof parsed.scripts === "object")
            scripts = parsed.scripts as Record<string, unknown>;
    } catch {
        return [];
    }
    const runner = nodeRunner(dir);
    const steps: string[] = [];
    if (typeof scripts.build === "string") steps.push(`${runner} run build`);
    if (typeof scripts.test === "string" && !NO_TEST.test(scripts.test)) steps.push(`${runner} test`);
    return steps;
}

/**
 * A build check to suggest for the repo in `dir`, from its build files: Go (`go build ./... && go vet ./... && go test
 * ./...`), Node (the package's build script if present, then its tests) and Rust (`cargo check --workspace`), joined
 * when the repo has several; null when it has none of them. Only ever printed by setup as a suggestion, never applied.
 */
export function checkSuggestion(dir: string): string | null {
    const steps: string[] = [];
    if (existsSync(join(dir, "go.mod"))) steps.push("go build ./... && go vet ./... && go test ./...");
    if (existsSync(join(dir, "package.json"))) steps.push(...nodeSteps(dir));
    if (existsSync(join(dir, "Cargo.toml"))) steps.push("cargo check --workspace");
    return steps.length === 0 ? null : steps.join(" && ");
}

/**
 * Setup's advice on the repo's production build: a repo that ships a container image builds it from what
 * `.dockerignore` lets in, which an in-clone build never sees (a file it strips, such as go.sum, breaks only that
 * build), so its check should build the image too. Null without a Dockerfile.
 */
export function imageBuildAdvice(dir: string): string | null {
    if (!existsSync(join(dir, "Dockerfile"))) return null;
    return (
        "the repo ships a Dockerfile: include the shipped image's build (e.g. `docker build .`) so the check sees " +
        "exactly what .dockerignore lets in"
    );
}

/**
 * `bin/toli project check <project> [--task T<n>] [--json]`: run the project's declared check on the checkout's files
 * as they are, uncommitted changes included, once per tree of those files (a pass on the same files is reused, never
 * rerun); exit 0 only when it passed. The pass is what `bin/toli commit` lands on.
 */
export async function projectCheckCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, { booleans: ["json"], values: ["task"] });
    args.maxPositional(1);
    const project = args.pos(0, "project");
    const recipe = declaredCheck(project);
    if (recipe === undefined) throw new ToliError(`unknown project "${project}"`);
    if (recipe === null)
        throw new ToliError(
            `${project} declares no build check: bin/toli project set ${project} --check "<command>" ` +
                `(bin/toli project setup ${project} suggests one)`,
        );
    const dir = workDir(project, args.str("task")).dir;
    const json = args.bool("json");
    const record = await runGate({ project, dir, recipe, files: true, json });
    if (json) printJson(record);
    if (record.status === "passed") return 0;
    warn(`toli: check ${outcomeText(record)}`);
    return 1;
}
