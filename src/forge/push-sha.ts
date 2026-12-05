// `bin/toli push <project> --sha <commit> --to <branch>` (T1063): push one named commit to one named branch of origin
// from whatever the checkout is on (a detached HEAD, a local branch that diverged), with no task worktree, so a box can
// push a verified bundle tip. It keeps a branch push's refusals and record: the user's word or a standing grant, the
// checkout, hook and release-train checks (src/forge/forge.ts), the project's gates, never forced (git refuses a
// non-fast-forward), and the push log.
import { git, resolveSha, treeSha } from "../core/git.ts";
import { out, run, runInherit, ToliError, warn } from "../core/util.ts";
import { runCheckInSlot } from "../fleet/check-slot.ts";
import { activeHookPath, lightPushCondition } from "../projects/hooks.ts";
import { declaredCheck, warnNoCheck } from "../projects/project-check.ts";
import { appendPush, type PushAttribution, pushLine } from "../records/push-log.ts";
import { checkBase } from "./check-base.ts";
import { type GatedPush, pushGates, slotFreePushSha } from "./gate-hook.ts";
import { baseText, provenPass, readRecord, recordFile, short } from "./gate-record.ts";

/** The commit (a full sha) and origin branch of `push --sha <commit> --to <branch>`. */
export type NamedCommit = { sha: string; to: string };

/**
 * `--sha <commit> --to <branch>` in `dir`: null when neither is given. They go together, and never with `--head`,
 * `--tag` or `--branch` (which name the checkout's own branch or a tag). The commit must be in `dir`, and `--to` a
 * valid branch name.
 */
export function namedCommit(
    dir: string,
    given: { sha: string | undefined; to: string | undefined },
    others: { head: string | undefined; tag: string | undefined; branch: string | undefined },
): NamedCommit | null {
    const { sha, to } = given;
    if (sha === undefined && to === undefined) return null;
    if (sha === undefined || to === undefined)
        throw new ToliError(
            "push --sha <commit> and --to <branch> go together: the commit and the origin branch it lands on",
        );
    if (others.head !== undefined || others.tag !== undefined || others.branch !== undefined)
        throw new ToliError("push --sha --to pushes one commit to one branch: it takes no --head, --tag or --branch");
    if (run(["git", "check-ref-format", "--branch", to]).code !== 0)
        throw new ToliError(`--to "${to}" is not a valid branch name`);
    const commit = resolveSha(dir, sha);
    if (commit === null)
        throw new ToliError(`refusing to push: ${dir} has no commit ${sha}; fetch or unbundle it there first`);
    return { sha: commit, to };
}

/**
 * The gates a push of `sha` passes, as a branch push's (pushGates): the project's declared check, then `extra`
 * (`--gate`). When the checkout's HEAD has `sha`'s tree they run there as for a branch push. Otherwise toli cannot run
 * them (a gate runs on a checkout's HEAD), so each must already have a sealed pass on `sha`'s tree, else the push is
 * refused, naming how to get one.
 */
async function commitGates(
    project: string,
    dir: string,
    sha: string,
    extra: string | undefined,
    waitMinutes: number,
): Promise<GatedPush> {
    const tree = treeSha(dir, sha);
    if (tree === treeSha(dir)) return await pushGates(project, dir, extra, waitMinutes);
    const declared = declaredCheck(project);
    if (declared === null) warnNoCheck(project, "push");
    const recipes = new Set([declared ?? undefined, extra].filter((recipe): recipe is string => recipe !== undefined));
    const at = checkBase(project, dir, sha);
    for (const recipe of recipes) {
        if (provenPass(readRecord(recordFile(project, tree, recipe)), project, tree, recipe, at)) continue;
        throw new ToliError(
            `refusing to push ${short(sha)}: no sealed pass of ${recipe} on its tree ${short(tree)} against ` +
                `${baseText(at)}, and ${dir} is at another tree, where toli cannot run it. In a clean checkout at ` +
                `${short(sha)} (git -C <checkout> switch --detach ${sha}), run bin/toli gate run ${project} --recipe ` +
                `"${recipe}", then push again`,
        );
    }
    return { sha: null, env: {}, skipHookAt: null, gatedAt: null };
}

/**
 * Push `named.sha` to origin's `refs/heads/<named.to>` from `dir`, after its gates (commitGates), and log it like a
 * branch push. Nothing is pushed or logged when origin's branch is already there. The pre-push hook runs as on a
 * branch push: skipped only for a gate that is all it runs (pushHookDecision), without a heavy-build slot when it
 * declares itself light or its heavy steps' gates passed on the commit's tree, else in one.
 */
export async function pushCommit(
    project: string,
    dir: string,
    named: NamedCommit,
    gates: { extra: string | undefined; waitMinutes: number },
    attribution: PushAttribution,
): Promise<void> {
    const ref = `refs/heads/${named.to}`;
    const before = git(dir, ["ls-remote", "origin", ref]);
    if (before.code !== 0)
        throw new ToliError(`git ls-remote origin failed: ${(before.stderr || before.stdout).trim()}`);
    const old = before.stdout.trim().split(/\s+/)[0] || null;
    if (old === named.sha) {
        out(`push log: nothing new on origin/${named.to}: it is already ${short(named.sha)}`);
        return;
    }
    const gate = await commitGates(project, dir, named.sha, gates.extra, gates.waitMinutes);
    const hook = gate.skipHookAt === null ? activeHookPath(dir, "pre-push") : null;
    const light = hook === null ? null : lightPushCondition(hook);
    if (light !== null)
        warn(`toli: the pre-push hook declares no heavy step with ${light}: pushing without a heavy-build slot`);
    const slotFree = hook === null || light !== null ? null : slotFreePushSha(project, dir, hook, named.sha);
    const flags = gate.skipHookAt === null ? [] : ["--no-verify"];
    const push = ["git", "-C", dir, "push", ...flags, "origin", `${named.sha}:${ref}`];
    const code =
        hook !== null && light === null && slotFree === null
            ? await runCheckInSlot(dir, project, hook, push, gate.env, gate.gatedAt !== null)
            : await runInherit(push, { env: gate.env });
    if (code !== 0) throw new ToliError(`git push origin ${short(named.sha)}:${ref} failed (exit ${code})`);
    out(`push log: ${pushLine(appendPush({ project, branch: named.to, old, new: named.sha, ...attribution }))}`);
}
