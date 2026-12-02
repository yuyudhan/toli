import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import { currentBranch, git, gitOk, headSha, isGitRepo } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { out, platform, printJson, run, runInherit, ToliError, warn } from "../core/util.ts";
import { runCheckInSlot } from "../fleet/check-slot.ts";
import { activeHookPath, lightPushCondition } from "../projects/hooks.ts";
import { requirePushHooks } from "../projects/hooks-gates.ts";
import { type Forge, findProject, type Project } from "../projects/projects.ts";
import { workDir } from "../projects/workspace.ts";
import { appendPush, type PushAttribution, pushAttribution, pushLine } from "../records/push-log.ts";
import { BitbucketClient, bitbucketCredentials, bitbucketCredentialsHelp } from "./bitbucket.ts";
import { holdCheckout } from "./checkout-hold.ts";
import { type ForgeClient, GhClient, GlabClient } from "./cli.ts";
import { parseGateWait } from "./gate.ts";
import { pushGates, slotFreePushSha } from "./gate-hook.ts";
import { requirePushAuthority, requirePushCheckout, requireTaskHead, workBranch } from "./push-checkout.ts";
import { namedCommit, pushCommit } from "./push-sha.ts";
import { pushTag } from "./push-tag.ts";

/** `--task T<n>`: the project command acts on that task's workspace (its worktree or task branch). */
const TASK_FLAG = "task";

/** A remote URL split into host and repository path (`owner/repo`, `group/sub/repo`). */
export type Remote = { host: string; path: string; ssh: boolean };

/** Parse https://, ssh:// and scp-style (`git@host:path`) remote URLs; null when no host/path can be read. */
export function parseRemote(url: string): Remote | null {
    const trimmed = url.trim();
    let host: string;
    let path: string;
    let ssh: boolean;
    const withScheme = /^([a-z][a-z0-9+.-]*):\/\/(?:[^@/]*@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(trimmed);
    if (withScheme) {
        ssh = !/^https?$/i.test(withScheme[1] as string);
        host = withScheme[2] as string;
        path = withScheme[3] as string;
    } else {
        const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.+)$/.exec(trimmed);
        if (!scp) return null;
        ssh = true;
        host = scp[1] as string;
        path = scp[2] as string;
    }
    path = path.replace(/\/+$/, "").replace(/\.git$/, "");
    if (!path.includes("/")) return null;
    return { host: host.toLowerCase(), path, ssh };
}

/** The real host behind an ssh alias (`ssh -G` reads ~/.ssh/config only; no connection is made). */
function resolveSshHost(alias: string): string {
    const result = run(["ssh", "-G", alias], { timeoutMs: 5_000 });
    if (result.code !== 0) return alias;
    const line = result.stdout.split("\n").find((entry) => entry.startsWith("hostname "));
    return line ? line.slice("hostname ".length).trim().toLowerCase() : alias;
}

export type GlabHost = { host: string; sshHost?: string };

/** glab's config.yml: `GLAB_CONFIG_DIR`, else the platform config dir, else ~/.config/glab-cli. */
function glabConfigPath(): string | null {
    const dirs = process.env.GLAB_CONFIG_DIR
        ? [process.env.GLAB_CONFIG_DIR]
        : [
              ...(process.env.XDG_CONFIG_HOME ? [join(process.env.XDG_CONFIG_HOME, "glab-cli")] : []),
              ...(platform() === "darwin" ? [join(homedir(), "Library", "Application Support", "glab-cli")] : []),
              join(homedir(), ".config", "glab-cli"),
          ];
    return dirs.map((dir) => join(dir, "config.yml")).find((file) => existsSync(file)) ?? null;
}

/** Host names and their `ssh_host` from glab's config; tokens in the same file are never read into the result. */
export function glabHosts(): GlabHost[] {
    const file = glabConfigPath();
    if (file === null) return [];
    const hosts: GlabHost[] = [];
    let inHosts = false;
    for (const line of readFileSync(file, "utf8").split("\n")) {
        if (/^\S/.test(line)) {
            inHosts = /^hosts:\s*$/.test(line);
            continue;
        }
        if (!inHosts) continue;
        const hostKey = /^ {4}([^\s#:][^:]*):\s*$/.exec(line);
        if (hostKey) {
            hosts.push({ host: (hostKey[1] as string).replace(/^["']|["']$/g, "").toLowerCase() });
            continue;
        }
        const sshHost = /^ {8}ssh_host:\s*["']?([^"'\s#]+)["']?\s*(#.*)?$/.exec(line);
        const current = hosts[hosts.length - 1];
        if (sshHost && current) current.sshHost = (sshHost[1] as string).toLowerCase();
    }
    return hosts;
}

export type ForgeTarget = {
    forge: Forge;
    /** Host the forge CLI/API addresses (github.com, the glab host, bitbucket.org). */
    host: string;
    hostSource: "forgeHost" | "glab config" | "origin";
    /** Repository path on the forge: owner/repo, group/sub/repo, workspace/repo. */
    repo: string;
    remote: string;
    /** The host as written in the remote URL (an ssh alias or ssh endpoint for ssh remotes). */
    remoteHost: string;
};

/** Detect the forge of a remote URL; per-project `forge`/`forgeHost` overrides win over detection. */
export function detectForge(url: string, overrides: { forge?: Forge; forgeHost?: string } = {}): ForgeTarget {
    const remote = parseRemote(url);
    if (!remote) throw new ToliError(`cannot read a host and repository path from remote "${url}"`);
    // For ssh remotes match both the written host and the ~/.ssh/config HostName it resolves to.
    const resolved = remote.ssh ? resolveSshHost(remote.host) : remote.host;
    const candidates = [remote.host, resolved];
    const glab = glabHosts();
    const glabBySsh = glab.find((entry) => entry.sshHost !== undefined && candidates.includes(entry.sshHost));
    const glabKnown = glabBySsh ?? glab.find((entry) => candidates.includes(entry.host));
    let forge = overrides.forge;
    if (forge === undefined) {
        if (candidates.some((host) => host === "github.com" || host.endsWith(".github.com"))) forge = "github";
        else if (candidates.includes("bitbucket.org")) forge = "bitbucket";
        else if (glabKnown || candidates.some((host) => host.includes("gitlab"))) forge = "gitlab";
    }
    if (forge === undefined)
        throw new ToliError(
            `cannot tell which forge serves ${remote.host}: set it with bin/toli project set <name> --forge github|gitlab|bitbucket`,
        );
    const base = { forge, repo: remote.path, remote: url, remoteHost: remote.host };
    if (overrides.forgeHost) return { ...base, host: overrides.forgeHost, hostSource: "forgeHost" };
    if (forge === "bitbucket") return { ...base, host: "bitbucket.org", hostSource: "origin" };
    if (forge === "gitlab" && glabKnown) return { ...base, host: glabKnown.host, hostSource: "glab config" };
    return { ...base, host: resolved, hostSource: "origin" };
}

/**
 * Detection for a registered project from its clone's configured `remote.origin.url` (raw, before `insteadOf`
 * rewriting), falling back to the registered URL when the clone is missing.
 */
export function projectForge(project: Project): ForgeTarget {
    const dir = paths.projectDir(project.name);
    const origin = isGitRepo(dir) ? git(dir, ["config", "--get", "remote.origin.url"]) : null;
    const url = origin && origin.code === 0 ? origin.stdout.trim() : project.url;
    if (!url) throw new ToliError(`${project.name} has no origin remote and no registered URL`);
    return detectForge(url, project);
}

export type Readiness = { ready: boolean; detail: string };

function firstLine(text: string): string {
    return (
        text
            .split("\n")
            .find((line) => line.trim() !== "")
            ?.trim() ?? ""
    );
}

/** Whether toli can talk to this forge host: CLI authenticated (gh/glab) or credentials present (Bitbucket). */
export function forgeReadiness(forge: Forge, host: string): Readiness {
    if (forge === "bitbucket") {
        const credentials = bitbucketCredentials();
        return credentials
            ? { ready: true, detail: `credentials from ${credentials.source} (email ${credentials.email})` }
            : { ready: false, detail: bitbucketCredentialsHelp() };
    }
    const cli = forge === "github" ? "gh" : "glab";
    const result = run([cli, "auth", "status", "--hostname", host], { timeoutMs: 30_000 });
    if (result.code === 127) return { ready: false, detail: `${cli} not found on PATH` };
    if (result.code === 0) return { ready: true, detail: `${cli} authenticated for ${host}` };
    const reason = firstLine(result.stderr || result.stdout);
    return { ready: false, detail: `${cli} not authenticated for ${host}${reason ? `: ${reason}` : ""}` };
}

export function clientFor(target: ForgeTarget, dir: string): ForgeClient {
    if (target.forge === "github")
        return new GhClient(target.host === "github.com" ? target.repo : `${target.host}/${target.repo}`, dir);
    if (target.forge === "gitlab") return new GlabClient(target.repo, target.host, dir);
    return new BitbucketClient(target.repo);
}

export function forgeCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(1);
    const project = findProject(args.pos(0, "project"));
    const target = projectForge(project);
    const readiness = forgeReadiness(target.forge, target.host);
    if (args.bool("json")) {
        printJson({ project: project.name, ...target, ...readiness });
        return;
    }
    out(`forge: ${target.forge}`);
    out(`host: ${target.host} (from ${target.hostSource})`);
    out(`repo: ${target.repo}`);
    out(`remote: ${target.remote}${target.remoteHost !== target.host ? ` (ssh host ${target.remoteHost})` : ""}`);
    out(`${readiness.ready ? "ready" : "not ready"}: ${readiness.detail}`);
}

/**
 * `git push -u origin <current branch>` as an explicit refs/heads refspec: never forced, never another ref. Refused
 * unless `--word` quotes the user's word for this push or the project has a standing push grant on this machine. Runs
 * in the task's workspace with `--task` (or from inside a task worktree), else in the project clone. A task's checkout
 * on another branch than its own (the one `bin/toli commit` commits on), `--branch <b>` on another branch, or a release
 * train's checkout without `--release-train` is refused before any hook or gate runs (src/forge/push-checkout.ts). A
 * push that moved origin's branch is recorded in this machine's push log
 * (src/records/push-log.ts), attributed with `--by`/`--for`/`--word` (or the issuing machine and task `bin/toli exec`
 * put in the environment). The project's declared build check (`project set --check`) and a `--gate "<recipe>"` run
 * first as gates and the push happens only once they passed on HEAD's tree, pushing exactly that commit (pushGates,
 * src/forge/gate-hook.ts); a pre-push hook that only repeats it is skipped for exactly the
 * gated commit, and one that asks `bin/toli gate check` runs for exactly that commit without queueing again for the
 * slot the gate held, taking one only at a heavy step it still runs (T28). A project whose pre-push hook runs pushes
 * in one heavy-build slot and its memory-capped scope (runCheckInSlot, src/fleet/check-slot.ts; from its first heavy
 * step with `--slot-at-heavy-step yes`), since the hook may run the long check itself: its cargo gets one slot's
 * share even through `just` without toli's cargo shim, and a `bin/toli gate run` it starts rides on that slot, unless
 * the hook declares the push light under its environment (`# toli-light-push: NAME=VALUE`, lightPushCondition) or
 * once the gate recipes it declares its only heavy steps passed on HEAD's tree (`# toli-light-push-after-gate:
 * <recipe>`, slotFreePushSha, decided before queueing). A hook declaring `# toli-push-slot-at-heavy-step` runs without
 * a slot and takes one only at its first heavy step, so one that skips its gate on a sealed pass never queues (T2408).
 * A push is refused when the repo declares a pre-push hook (src/projects/hooks.ts) that git would not run, so the
 * project's own check never silently skips; `--no-hooks-ok` pushes anyway. Other declared hooks that are not
 * installed only warn. `--tag <name>` pushes that one local tag instead of the branch (pushTag,
 * src/forge/push-tag.ts), under the same authority, checkout and hook checks; it runs no gate itself. `--head <branch>`
 * (with `--task`) pushes that branch instead of the one the task's worktree is on or records, when the branch is
 * exactly the worktree's HEAD commit; `pr create --task T<n> --head <branch>` then opens the pull request from it.
 * Without `--head`, the one other branch at a task's HEAD that carries commits its base lacks is the one pushed
 * (workBranch, T4221). `--sha <commit> --to <branch>` pushes that commit to origin's `<branch>` whatever the checkout
 * is on (a detached HEAD, a diverged branch), with no task worktree (pushCommit, src/forge/push-sha.ts), under the
 * same authority, checkout, hook and gate checks, and logged the same way.
 */
export async function pushCommand(argv: string[]): Promise<void> {
    const args = new Args(argv, {
        values: [TASK_FLAG, "branch", "head", "by", "for", "word", "gate", "gate-wait", "tag", "sha", "to"],
        booleans: ["no-hooks-ok", "release-train"],
    });
    args.maxPositional(1);
    const project = args.pos(0, "project");
    const work = workDir(project, args.str(TASK_FLAG));
    const { dir, task } = work;
    const tag = args.str("tag");
    if (tag !== undefined && args.str("gate") !== undefined)
        throw new ToliError(
            "push --tag runs no gate: gate the tagged commit with `bin/toli gate run` first; its sealed pass is what lets the tag push skip the pre-push hook",
        );
    const named = args.str("head");
    const commit = namedCommit(
        dir,
        { sha: args.str("sha"), to: args.str("to") },
        { head: named, tag, branch: args.str("branch") },
    );
    if (named !== undefined && (task === null || tag !== undefined))
        throw new ToliError(
            "push --head needs --task <T-id> (the task's worktree it names a branch of) and pushes a branch, not a --tag",
        );
    if (named !== undefined) requireTaskHead(work, named, "push", true);
    const branch =
        commit?.to ?? named ?? (tag === undefined ? workBranch(work, "push") : (currentBranch(dir) ?? "HEAD"));
    const checkout = { expected: args.str("branch"), train: args.bool("release-train"), ownTask: task?.id ?? null };
    requirePushCheckout(project, dir, branch, checkout);
    const attribution = pushAttribution(args, task?.id);
    requirePushAuthority(project, attribution.word);
    requirePushHooks(project, dir, args.bool("no-hooks-ok"));
    const gates = { extra: args.str("gate"), waitMinutes: parseGateWait(args.str("gate-wait")) };
    // From here a hook or gate tests `dir`'s tree: the push holds it until it ends (T4675, src/forge/checkout-hold.ts).
    await holdCheckout("push", project, dir, () => {
        if (tag !== undefined) return pushTag(project, dir, tag, attribution);
        if (commit !== null) return pushCommit(project, dir, commit, gates, attribution);
        return pushBranch(project, dir, branch, gates, attribution);
    });
}

/** Push `branch` from `dir` to origin's same branch, through `gates` and the pre-push hook, and log it. */
async function pushBranch(
    project: string,
    dir: string,
    branch: string,
    gates: { extra: string | undefined; waitMinutes: number },
    attribution: PushAttribution,
): Promise<void> {
    const ref = `refs/heads/${branch}`;
    const gate = await pushGates(project, dir, gates.extra, gates.waitMinutes);
    const { env: gateEnv, skipHookAt, gatedAt } = gate;
    const before = git(dir, ["ls-remote", "origin", ref]);
    if (before.code !== 0)
        throw new ToliError(`git ls-remote origin failed: ${(before.stderr || before.stdout).trim()}`);
    const old = before.stdout.trim().split(/\s+/)[0] || null;
    const hook = skipHookAt === null ? activeHookPath(dir, "pre-push") : null;
    const light = hook === null ? null : lightPushCondition(hook);
    if (light !== null)
        warn(`toli: the pre-push hook declares no heavy step with ${light}: pushing without a heavy-build slot`);
    // A gated push, a skipped hook, or one run slot-free on passes of HEAD (slotFreePushSha) pushes that sha, not the
    // branch (which could move to a tree no gate passed on); git sets no upstream for a sha, so it is set below.
    const slotFree =
        hook === null || light !== null ? null : slotFreePushSha(project, dir, hook, gate.sha ?? headSha(dir));
    const pinned = skipHookAt ?? slotFree ?? gate.sha;
    const flags = skipHookAt !== null ? ["--no-verify"] : pinned === null ? ["-u"] : [];
    const push = ["git", "-C", dir, "push", ...flags, "origin", `${pinned ?? ref}:${ref}`];
    const code =
        hook !== null && light === null && slotFree === null
            ? await runCheckInSlot(dir, project, hook, push, gateEnv, gatedAt !== null)
            : await runInherit(push, { env: gateEnv });
    if (code !== 0) throw new ToliError(`git push origin ${branch} failed (exit ${code})`);
    if (pinned !== null) {
        gitOk(dir, ["config", `branch.${branch}.remote`, "origin"]);
        gitOk(dir, ["config", `branch.${branch}.merge`, ref]);
    }
    const pushed = pinned ?? headSha(dir, ref);
    if (pushed === old) {
        out(`push log: nothing new on origin/${branch}`);
        return;
    }
    out(`push log: ${pushLine(appendPush({ project, branch, old, new: pushed, ...attribution }))}`);
}
