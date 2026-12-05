// `bin/toli push --gate "<recipe>"` and the repo's own pre-push hook: one gate run per push (T1418). A hook that runs
// exactly the gate's recipe and nothing else would repeat a run that just passed, so the push skips it, but only when
// the gate's sealed pass (src/forge/gate-record.ts) is for the tree of exactly the commit being pushed, the checkout is
// exactly that commit, and the hook's one command is the recipe's text. Anything else keeps the hook: another command,
// a hook doing more (a secret scan, a second check), a hook in another language, a moved HEAD, a dirty checkout. A
// hook doing more skips only its own gate step, by asking `bin/toli gate check --sha` for it (T598): toli cannot run
// part of a hook, and only the hook knows which of its steps is the gate, so the reason says whether it asks.
import { readFileSync } from "node:fs";
import { headSha, resolveSha, treeSha } from "../core/git.ts";
import { out, ToliError, warn } from "../core/util.ts";
import { activeHookPath } from "../projects/hooks.ts";
import { declaredCheck, warnNoCheck } from "../projects/project-check.ts";
import { checkBase } from "./check-base.ts";
import { changesText, checkoutChanges, type GateRun, gateForPush } from "./gate.ts";
import { baseText, logDecision, provenPass, readRecord, recordFile, short } from "./gate-record.ts";

/** A shebang git's own `sh` reading would match: a POSIX-family shell, directly or through env. */
const SHELL_SHEBANG = /^#!\s*(?:\/usr\/bin\/env\s+)?(?:\/\S*\/)?(?:sh|bash|dash|zsh|ksh)(?:\s|$)/;
/** `set -e`, `set -euo pipefail`, `set -o errexit`: shell options that change no command the hook runs. */
const SET_OPTIONS = /^set(?:\s+(?:[-+][a-zA-Z]*o\s+[a-z]+|[-+][a-zA-Z]+))+$/;

/**
 * The one command a plain shell hook runs (an `exec` prefix dropped), or null when it runs none, several, or is not a
 * shell script. Comments, blank lines and `set` options are not commands.
 */
export function hookCommand(script: string): string | null {
    const lines = script.split("\n");
    if (lines[0]?.startsWith("#!")) {
        if (!SHELL_SHEBANG.test(lines[0])) return null;
        lines.shift();
    }
    const commands = lines.map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
    const run = commands.filter((line) => !SET_OPTIONS.test(line));
    if (run.length !== 1) return null;
    return (run[0] as string).replace(/^exec\s+/, "");
}

export type HookDecision = { skip: true; message: string } | { skip: false; reason: string };

/**
 * Whether `git push` may skip the active pre-push hook of `dir` because the gate `recipe` of `project` already passed
 * on commit `sha`: the hook runs only that recipe, HEAD is still `sha`, the checkout is exactly HEAD, and a sealed
 * pass exists for HEAD's tree. The reason names the first condition that failed.
 */
export function pushHookDecision(input: { project: string; dir: string; recipe: string; sha: string }): HookDecision {
    const { project, dir, recipe, sha } = input;
    const hook = activeHookPath(dir, "pre-push");
    if (hook === null) return { skip: false, reason: "no pre-push hook is active" };
    const script = readFileSync(hook, "utf8");
    const command = hookCommand(script);
    if (command === null) return { skip: false, reason: moreThanTheGate(hook, script, project, recipe) };
    if (command !== recipe.trim()) return { skip: false, reason: `${hook} runs ${command}, not the gate ${recipe}` };
    const head = headSha(dir);
    if (head !== sha) return { skip: false, reason: `HEAD is now ${short(head)}, not the gated ${short(sha)}` };
    const changes = checkoutChanges(dir);
    if (changes !== null) return { skip: false, reason: `the checkout differs from HEAD (${changesText(changes)})` };
    const tree = treeSha(dir);
    const at = checkBase(project, dir);
    const record = readRecord(recordFile(project, tree, recipe));
    if (record === null || !provenPass(record, project, tree, recipe, at))
        return { skip: false, reason: `no sealed pass of ${recipe} on tree ${short(tree)} against ${baseText(at)}` };
    return {
        skip: true,
        message:
            `skipping the pre-push hook ${hook}: it runs only ${recipe}, which passed on ${short(sha)} (tree ` +
            `${short(tree)}, proof ${short(record.proof ?? "")}); pushing exactly that commit with --no-verify`,
    };
}

/** `bin/toli gate check` in a hook's text: the documented way a hook skips its own gate step on a passed tree. */
const ASKS_GATE_CHECK = /\bgate\s+check\b/;

/**
 * Why a hook that is not just the gate (more than one command, or not a plain shell script) still runs, and what
 * happens to its gate step: skipped when that step asks `gate check` for the pushed sha and recipe (a sealed pass
 * answers it), rerun when the hook never asks.
 */
function moreThanTheGate(hook: string, script: string, project: string, recipe: string): string {
    const check = `bin/toli gate check ${project} --sha <pushed sha> --recipe "${recipe}"`;
    if (ASKS_GATE_CHECK.test(script))
        return `${hook} is not only the gate ${recipe}, so it runs; its gate step is skipped where it asks ${check}`;
    return (
        `${hook} is not only the gate ${recipe} and never asks bin/toli gate check, so a gate step in it reruns; ` +
        `guard that step with ${check} (docs/delivery.md, Gates)`
    );
}

/** `# toli-light-push-after-gate: <recipe>`: a gate recipe (exact text) that is one of the hook's only heavy steps. */
const LIGHT_AFTER_GATE = /^#\s*toli-light-push-after-gate:[ \t]*(\S[^\n]*?)\s*$/gm;

/**
 * The commit `bin/toli push` may push, running the pre-push `hook` of `dir` without a heavy-build slot, because every
 * gate recipe the hook declares its only heavy steps (`# toli-light-push-after-gate: <recipe>` lines, each guarded in
 * the hook by `bin/toli gate check`) has a sealed pass on the tree of `sha` (default HEAD), so the hook skips them:
 * that sha, which the push must then push exactly. Null when the hook declares none or one has no pass there (said on
 * stderr), and the push keeps its slot. Decided before the push queues, so it never waits for a slot only to skip its
 * gate (T2211).
 */
export function slotFreePushSha(project: string, dir: string, hook: string, sha = headSha(dir)): string | null {
    const recipes = [...readFileSync(hook, "utf8").matchAll(LIGHT_AFTER_GATE)].map(([, recipe]) => recipe ?? "");
    if (recipes.length === 0) return null;
    const tree = treeSha(dir, sha);
    const at = checkBase(project, dir, sha);
    const proofs: string[] = [];
    for (const recipe of recipes) {
        const record = readRecord(recordFile(project, tree, recipe));
        if (record === null || !provenPass(record, project, tree, recipe, at)) {
            warn(
                `toli: the pre-push hook takes a heavy-build slot: no sealed pass of ${recipe} on tree ${short(tree)} ` +
                    `against ${baseText(at)}`,
            );
            return null;
        }
        proofs.push(`${recipe} (proof ${short(record.proof ?? "")})`);
    }
    warn(
        `toli: the pre-push hook ${hook} declares no heavy step once its gate passed, and ${proofs.join(", ")} passed ` +
            `on tree ${short(tree)} (commit ${short(sha)}): pushing exactly that commit without a heavy-build slot`,
    );
    return sha;
}

/**
 * `# toli-tag-push-after-gate: <recipe>`: a gate recipe (exact text) whose sealed pass on a tag's tree is everything the
 * hook checks when a push carries only tags.
 */
const TAG_AFTER_GATE = /^#\s*toli-tag-push-after-gate:[ \t]*(\S[^\n]*?)\s*$/gm;

/** One ref a push updates: the object it sends (a sha) and the remote ref it lands as (`refs/tags/v1.2.3`). */
export type PushedRef = { object: string; remote: string };

/**
 * Whether a push of exactly `refs` may skip the pre-push `hook` of `dir` (T2288): every ref is a tag, the hook declares
 * the gate recipes that are all it checks on such a push (`# toli-tag-push-after-gate: <recipe>` lines, the project's
 * word about its own hook), and each of them has a sealed pass (gate-record.ts) on the tree of every tagged commit. A
 * tag on a tree the gate already passed would only make the hook repeat that run. Any branch in the push, no
 * declaration, or a tree without a sealed pass keeps the hook; the reason names the first condition that failed.
 */
export function tagPushHookDecision(project: string, dir: string, hook: string, refs: PushedRef[]): HookDecision {
    if (refs.length === 0) return { skip: false, reason: "the push names no ref" };
    const branch = refs.find((ref) => !ref.remote.startsWith("refs/tags/"));
    if (branch !== undefined) return { skip: false, reason: `the push also carries ${branch.remote}, not only tags` };
    const recipes = [...readFileSync(hook, "utf8").matchAll(TAG_AFTER_GATE)].map(([, recipe]) => recipe ?? "");
    if (recipes.length === 0)
        return { skip: false, reason: `${hook} declares no \`# toli-tag-push-after-gate: <recipe>\` for a tag push` };
    const proofs: string[] = [];
    for (const ref of refs) {
        const tag = ref.remote.slice("refs/tags/".length);
        const commit = resolveSha(dir, ref.object);
        if (commit === null) return { skip: false, reason: `tag ${tag} names no commit` };
        const tree = treeSha(dir, commit);
        const at = checkBase(project, dir, commit);
        for (const recipe of recipes) {
            const record = readRecord(recordFile(project, tree, recipe));
            if (record === null || !provenPass(record, project, tree, recipe, at))
                return {
                    skip: false,
                    reason: `no sealed pass of ${recipe} on tree ${short(tree)} of tag ${tag} (commit ${short(commit)}) against ${baseText(at)}`,
                };
            proofs.push(`${recipe} on tree ${short(tree)} of tag ${tag} (proof ${short(record.proof ?? "")})`);
        }
    }
    return {
        skip: true,
        message:
            `skipping the pre-push hook ${hook}: the push carries only tags, and ${proofs.join(", ")} passed, which ` +
            "the hook declares is all it checks on a tag push; pushing exactly those tags with --no-verify",
    };
}

/**
 * `push --gate`: run the gate until it passed on HEAD's tree (gateForPush), then return what the push needs. `sha` is
 * the commit whose tree the gate passed on: the push pushes exactly it, never a branch tip that moved since. `env`
 * (TOLI_GATE_PROJECT, _SHA, _TREE, _RECIPE) tells the push's hooks which gate passed; a hook must still ask
 * `bin/toli gate check`, since anyone can set the variables. `skipHookAt` is the gated commit when the active pre-push
 * hook would only repeat the gate there (pushHookDecision): the push must then push exactly that sha with
 * `--no-verify`. Either way the decision is printed, and a skip is logged as `hook-skip` in logs/gates.log. `gatedAt`
 * is the gated commit when the hook still runs but asks `gate check`, so its gate step skips on the pass the gate just
 * sealed: the push then never queues again for the slot the gate held (T28); the hook takes one only at a heavy step
 * it still runs (runCheckInSlot).
 */
export async function gatePush(
    input: GateRun,
    waitMinutes: number,
): Promise<{ sha: string; env: Record<string, string>; skipHookAt: string | null; gatedAt: string | null }> {
    const { project, dir, recipe } = input;
    const gate = await gateForPush(input, waitMinutes);
    const sha = headSha(dir);
    if (treeSha(dir, sha) !== gate.tree)
        throw new ToliError(
            `refusing to push: HEAD moved to ${short(sha)} (another tree) right after the gate passed on ${short(gate.sha)}; run the push again`,
        );
    const env = { TOLI_GATE_PROJECT: project, TOLI_GATE_SHA: sha, TOLI_GATE_TREE: gate.tree, TOLI_GATE_RECIPE: recipe };
    const hook = activeHookPath(dir, "pre-push");
    if (hook === null) return { sha, env, skipHookAt: null, gatedAt: null };
    const decision = pushHookDecision({ project, dir, recipe, sha });
    if (!decision.skip) {
        out(`push: running the pre-push hook: ${decision.reason}`);
        const asks = ASKS_GATE_CHECK.test(readFileSync(hook, "utf8"));
        return { sha, env, skipHookAt: null, gatedAt: asks ? sha : null };
    }
    logDecision({ project, sha }, "hook-skip", decision.message);
    out(`push: ${decision.message}`);
    return { sha, env, skipHookAt: sha, gatedAt: null };
}

/** What a branch push needs from its gates (gatePush); `sha` null when no gate ran. */
export type GatedPush = {
    sha: string | null;
    env: Record<string, string>;
    skipHookAt: string | null;
    gatedAt: string | null;
};

/**
 * Every gate a branch push of `project` runs (T3299): its declared build check (`project set --check`), then `extra`
 * (`--gate "<recipe>"`) when that is another recipe, each until it passed on HEAD's tree; the push then carries
 * exactly the commit both passed on. A project that declares none pushes with a loud warning, gated by `extra` alone.
 */
export async function pushGates(
    project: string,
    dir: string,
    extra: string | undefined,
    waitMinutes: number,
): Promise<GatedPush> {
    const declared = declaredCheck(project);
    if (declared === null) warnNoCheck(project, "push");
    const own = declared ?? undefined;
    const checked =
        own !== undefined && extra !== undefined && extra !== own
            ? await gateForPush({ project, dir, recipe: own, json: false }, waitMinutes)
            : null;
    const recipe = extra ?? own;
    if (recipe === undefined) return { sha: null, env: {}, skipHookAt: null, gatedAt: null };
    const gate = await gatePush({ project, dir, recipe, json: false }, waitMinutes);
    if (checked !== null && treeSha(dir, gate.sha) !== checked.tree)
        throw new ToliError(
            `refusing to push: HEAD moved to ${short(gate.sha)} (another tree) after ${own} passed on ${short(checked.sha)}; run the push again`,
        );
    return gate;
}
