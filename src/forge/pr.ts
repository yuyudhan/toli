// `bin/toli pr create|status|list|merge`: pull requests on the project's forge (GitHub through gh, GitLab through
// glab, Bitbucket Cloud through its REST API), detected by projectForge (src/forge/forge.ts).
import { existsSync, readFileSync } from "node:fs";
import { Args } from "../core/args.ts";
import { git, headSha, resolveSha } from "../core/git.ts";
import { addressName } from "../core/persona.ts";
import { out, printJson, ToliError } from "../core/util.ts";
import { originDefault } from "../projects/base-branch.ts";
import { checkHint, requireHeadCheck } from "../projects/project-check.ts";
import { findProject, projectCloneDir } from "../projects/projects.ts";
import { workDir } from "../projects/workspace.ts";
import { authorLabel, MERGE_METHODS, type MergeMethod, type PrStatus, type PrSummary } from "./cli.ts";
import { clientFor, projectForge } from "./forge.ts";
import { createVerified, requireOwnPr, updateVerified } from "./pr-verify.ts";
import { requireTaskHead, workBranch } from "./push-checkout.ts";

/** `--task T<n>`: the command acts on that task's workspace (its worktree or task branch). */
const TASK_FLAG = "task";

/**
 * Refuse unless origin has `branch` and it contains `tip`, the local commit the pull request is meant to carry (null
 * when `branch` has no local copy: origin's branch is the head as it stands, and its absence means no such branch).
 * `pushHint` names the push command to run.
 */
function requirePushed(dir: string, pushHint: string, branch: string, tip: { name: string; sha: string } | null): void {
    const remote = git(dir, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
    if (remote.code !== 0)
        throw new ToliError(`git ls-remote origin failed: ${(remote.stderr || remote.stdout).trim()}`);
    const remoteSha = remote.stdout.trim().split(/\s+/)[0] ?? "";
    const push = `run ${pushHint} first (only with ${addressName()}'s word to push, or the project's standing push grant)`;
    if (remoteSha === "" && tip === null)
        throw new ToliError(`refusing: head branch ${branch} does not exist locally or on origin`);
    if (remoteSha === "") throw new ToliError(`refusing: branch ${branch} is not on origin; ${push}`);
    if (tip === null || remoteSha === tip.sha) return;
    if (git(dir, ["merge-base", "--is-ancestor", tip.sha, remoteSha]).code !== 0)
        throw new ToliError(
            `refusing: origin/${branch} does not contain local ${tip.name} ${tip.sha.slice(0, 12)}; ${push}`,
        );
}

/**
 * Refuse a pull request that cannot be the one meant (T1139): one from origin's default branch, one from its own base,
 * and one whose head has no commits the base lacks (an empty PR). `base` undefined: the forge targets origin's default
 * branch. Both branches are fetched first, so the comparison is origin's, not this clone's last fetch.
 */
function requirePrSource(dir: string, head: string, base: string | undefined): void {
    const fix = "pass --head <branch> naming the branch to merge";
    const fallback = originDefault(dir);
    if (head === fallback)
        throw new ToliError(`refusing: the source ${head} is origin's default branch, not a branch to merge; ${fix}`);
    const target = base ?? fallback;
    if (target === null) throw new ToliError(`cannot tell origin's default branch in ${dir}; pass --base <branch>`);
    if (head === target) throw new ToliError(`refusing: the source ${head} is the base branch itself; ${fix}`);
    const refs = [head, target].map((branch) => `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
    const fetched = git(dir, ["fetch", "--quiet", "--no-tags", "origin", ...refs]);
    if (fetched.code !== 0)
        throw new ToliError(`git fetch origin ${head} ${target} failed: ${(fetched.stderr || fetched.stdout).trim()}`);
    const ahead = git(dir, ["rev-list", "--count", `refs/remotes/origin/${target}..refs/remotes/origin/${head}`]);
    if (ahead.code !== 0)
        throw new ToliError(`git rev-list origin/${target}..origin/${head} failed: ${ahead.stderr.trim()}`);
    if (ahead.stdout.trim() === "0")
        throw new ToliError(
            `refusing: origin/${head} has no commits that origin/${target} lacks, so the pull request would be empty; ${fix}`,
        );
}

function statusLines(pr: PrStatus): string[] {
    const mergeable = pr.mergeable === null ? "unknown" : pr.mergeable ? "yes" : "no";
    return [
        `#${pr.id} ${pr.title}`,
        `author: ${authorLabel(pr.author)}`,
        `state: ${pr.state}${pr.draft ? " (draft)" : ""}`,
        `branches: ${pr.source} -> ${pr.target}`,
        `mergeable: ${mergeable}${pr.mergeDetail ? ` (${pr.mergeDetail})` : ""}`,
        `ci: ${pr.ci}`,
        ...pr.checks.map((check) => `  ${check.state} ${check.name}`),
        `url: ${pr.url}`,
    ];
}

function summaryLine(pr: PrSummary): string {
    return `#${pr.id}\t${pr.state}${pr.draft ? " (draft)" : ""}\t${pr.source} -> ${pr.target}\t${pr.title}\t${pr.url}\t${authorLabel(pr.author)}`;
}

/**
 * Open a pull request from `--head <branch>` (default: the checkout's branch, the task's branch with `--task`), which
 * must be on origin with its local commits, and must not be origin's default branch, the base itself, or a branch with
 * no commits the base lacks on origin. With `--task` a named head must also carry the task worktree's commits (it
 * may differ from the task's recorded branch: `push --task T<n> --head <b>` then this with the same `--head`). A pull
 * request already open from that head is refused, naming it, so a checkout on the wrong branch can never silently
 * re-title another PR; `--update` edits that one instead. Every pull request the forge returns is checked to be this
 * repository's and from that head before it is named, edited or printed (src/forge/pr-verify.ts). Each `--reviewer`
 * is resolved to the forge's id before anything is opened or edited; `--update` adds them to the pull request's.
 */
async function prCreate(argv: string[]): Promise<void> {
    const args = new Args(argv, {
        values: ["title", "body", "body-file", "base", "head", "reviewer", TASK_FLAG],
        booleans: ["draft", "update"],
    });
    args.maxPositional(1);
    const asked = args.all("reviewer").map((reviewer) => reviewer.trim());
    if (asked.includes("")) throw new ToliError("pr create --reviewer needs a name, email or id");
    const project = findProject(args.pos(0, "project"));
    const work = workDir(project.name, args.str(TASK_FLAG));
    const dir = work.dir;
    const title = args.str("title");
    if (!title) throw new ToliError("pr create needs --title <title>");
    const bodyText = args.str("body");
    const bodyFile = args.str("body-file");
    if ((bodyText === undefined) === (bodyFile === undefined))
        throw new ToliError("pr create needs exactly one of --body <text> or --body-file <file>");
    if (bodyFile !== undefined && !existsSync(bodyFile)) throw new ToliError(`--body-file ${bodyFile} does not exist`);
    const update = args.bool("update");
    if (update && args.bool("draft"))
        throw new ToliError("pr create --update keeps the pull request's draft state; drop --draft");
    const body = bodyText ?? readFileSync(bodyFile as string, "utf8");
    const pushHint = `bin/toli push ${project.name}${work.task === null ? "" : ` --task ${work.task.id}`}`;
    const named = args.str("head");
    let head: string;
    let checkRev = "HEAD";
    if (named === undefined) {
        head = workBranch(work, "open a pull request");
        requirePushed(dir, pushHint, head, { name: "HEAD", sha: headSha(dir) });
    } else {
        head = named;
        if (work.task !== null) requireTaskHead(work, head, "open a pull request", false);
        const local = resolveSha(dir, `refs/heads/${head}`);
        const hint = work.task === null ? `${pushHint} from a checkout on ${head}` : `${pushHint} --head ${head}`;
        requirePushed(dir, hint, head, local === null ? null : { name: head, sha: local });
        checkRev = local ?? `refs/remotes/origin/${head}`;
    }
    const base = args.str("base") ?? work.task?.workspace?.base ?? undefined;
    requirePrSource(dir, head, base);
    requireHeadCheck(project.name, dir, checkHint(project.name, work.task?.id), checkRev);
    const target = projectForge(project);
    const client = clientFor(target, dir);
    const reviewers = asked.length === 0 ? [] : await client.resolveReviewers(asked);
    const req = { title, body, head, draft: args.bool("draft"), reviewers, ...(base === undefined ? {} : { base }) };
    const found = await client.openFrom(head);
    const open = found === null ? null : requireOwnPr(found, target, head);
    if (update) {
        if (open === null)
            throw new ToliError(`refusing --update: no open pull request with head ${head}; drop --update to open one`);
        const url = await updateVerified(client, target, open, req);
        out(`updated pull request #${open.id} (head ${head}): ${url}`);
        return;
    }
    if (open !== null)
        throw new ToliError(
            `refusing: an open pull request already has head ${head}: ${open.url} (#${open.id} "${open.title}"); ` +
                "pass --update to edit it, or --head <branch> to open one from another branch",
        );
    out(await createVerified(client, target, req));
}

/**
 * `--body` prints only the description the forge holds now, verbatim but for a final newline (nothing at all when it
 * is empty), so a body edited on the forge can be saved and passed back to `pr create --update --body-file`; `--json`
 * always carries it as `body`.
 */
async function prStatus(argv: string[]): Promise<void> {
    const args = new Args(argv, { booleans: ["json", "body"], values: [TASK_FLAG] });
    args.maxPositional(2);
    if (args.bool("json") && args.bool("body"))
        throw new ToliError("pr status --json already carries the description as body; drop --body");
    const project = findProject(args.pos(0, "project"));
    const work = workDir(project.name, args.str(TASK_FLAG));
    const id = args.positional[1];
    const ref = id !== undefined ? { id } : { branch: workBranch(work, "find the pull request of the current branch") };
    const target = projectForge(project);
    const status = await clientFor(target, work.dir).status(ref);
    requireOwnPr(status, target, ref.branch ?? status.source);
    if (args.bool("json")) printJson(status);
    else if (args.bool("body")) {
        if (status.body !== "") out(status.body);
    } else out(statusLines(status).join("\n"));
}

async function prList(argv: string[]): Promise<void> {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(1);
    const project = findProject(args.pos(0, "project"));
    const prs = await clientFor(projectForge(project), projectCloneDir(project.name)).list();
    if (args.bool("json")) printJson(prs);
    else out(prs.length === 0 ? "no open pull requests" : prs.map(summaryLine).join("\n"));
}

async function prMerge(argv: string[]): Promise<void> {
    const args = new Args(argv, { values: ["method"] });
    args.maxPositional(2);
    const project = findProject(args.pos(0, "project"));
    const id = args.pos(1, "id");
    const method = args.str("method");
    if (method !== undefined && !(MERGE_METHODS as readonly string[]).includes(method))
        throw new ToliError(`--method must be one of ${MERGE_METHODS.join(", ")}`);
    const client = clientFor(projectForge(project), projectCloneDir(project.name));
    out(await client.merge(id, method as MergeMethod | undefined));
}

const PR_SUBCOMMANDS: Record<string, (argv: string[]) => Promise<void>> = {
    create: prCreate,
    status: prStatus,
    list: prList,
    merge: prMerge,
};

/** `bin/toli pr <subcommand>`; the exit code is 0, failures throw. */
export async function prCommand(argv: string[]): Promise<number> {
    const [sub, ...rest] = argv;
    const handler = sub !== undefined && Object.hasOwn(PR_SUBCOMMANDS, sub) ? PR_SUBCOMMANDS[sub] : undefined;
    if (!handler) throw new ToliError("usage: toli pr create|status|list|merge <project> ...");
    await handler(rest);
    return 0;
}
