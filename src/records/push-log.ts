// The push log: data/pushes.jsonl on the machine whose clone pushed, one JSON line per push. A push carried out here
// on another machine's behalf (a jawan there running `bin/toli push` over ssh, or a raw `git push` followed by
// `bin/toli push-log add`) otherwise leaves only an `update by push` reflog entry, and jawans here would read it as
// an unexplained push. `bin/toli digest` lists the recent ones.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { Args } from "../core/args.ts";
import { hasMachine, loadMachine } from "../core/config.ts";
import { currentBranch, git, gitOk } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { now, out, printJson, requireName, ToliError, writeTextAtomic } from "../core/util.ts";
import { toliSelfCheckout } from "../projects/builtin.ts";
import { projectCloneDir } from "../projects/projects.ts";

/**
 * Set by `bin/toli exec` for the headless run it starts: the machine that issued the run and its task there, so a
 * push in that run is attributed without the prompt having to spell out `--by`/`--for`.
 */
export const ISSUED_BY_ENV = "TOLI_ISSUED_BY";
export const ISSUED_TASK_ENV = "TOLI_ISSUED_TASK";

export type PushRecord = {
    /** When the push was recorded (ISO). */
    at: string;
    /** The machine whose clone pushed (where this log lives). */
    machine: string;
    project: string;
    branch: string;
    /** origin's branch tip before the push; null for a new branch. */
    old: string | null;
    /** origin's branch tip after the push. */
    new: string;
    /** The machine that asked for the push (this machine for a local push). */
    by: string;
    /** The task on the issuing machine the push carries out, if any. */
    task: string | null;
    /** The owner's word for this push, quoted verbatim, if given. */
    word: string | null;
};

export type PushAttribution = { by: string; task: string | null; word: string | null };

const RECENT_DAYS = 7;
const RECENT_LIMIT = 5;
const SHORT_SHA = 9;
/** Where a tag push is logged: `bin/toli push --tag` records its push under the tag's full ref. */
const TAG_PREFIX = "refs/tags/";

function machineName(): string {
    return hasMachine() ? loadMachine().name : "(unnamed)";
}

/**
 * `--by`/`--for`/`--word`. `--by` defaults to the exec environment's issuing machine, else this machine; `--for` to
 * the exec environment's task, else `localTask` (this machine's `--task`), else none.
 */
export function pushAttribution(args: Args, localTask?: string): PushAttribution {
    const by = args.str("by") || process.env[ISSUED_BY_ENV] || undefined;
    const task = args.str("for") || process.env[ISSUED_TASK_ENV] || localTask || undefined;
    const word = args.str("word")?.trim() ?? "";
    return {
        by: by === undefined ? machineName() : requireName("machine", by),
        task: task === undefined ? null : requireName("task", task),
        word: word === "" ? null : word,
    };
}

export function appendPush(entry: Omit<PushRecord, "at" | "machine">): PushRecord {
    const record: PushRecord = { at: now().toISOString(), machine: machineName(), ...entry };
    const file = paths.pushLog();
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    return record;
}

function isPushRecord(value: unknown): value is PushRecord {
    if (typeof value !== "object" || value === null) return false;
    const entry = value as Record<string, unknown>;
    const text = (key: string): boolean => typeof entry[key] === "string";
    const nullableText = (key: string): boolean => entry[key] === null || text(key);
    return (
        ["at", "machine", "project", "branch", "new", "by"].every(text) && ["old", "task", "word"].every(nullableText)
    );
}

/** The log's non-empty lines, each with its push record or null for a line that is not one (a torn write). */
function logLines(): { line: string; record: PushRecord | null }[] {
    const file = paths.pushLog();
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => {
            try {
                const parsed: unknown = JSON.parse(line);
                return { line, record: isPushRecord(parsed) ? parsed : null };
            } catch {
                return { line, record: null };
            }
        });
}

/** Every logged push, oldest first. A line that is not a push record (a torn write) is skipped, never fatal. */
export function listPushes(): PushRecord[] {
    return logLines().flatMap(({ record }) => (record === null ? [] : [record]));
}

/** Pushes of the last week, newest first, at most five: the digest's "recent pushes". */
export function recentPushes(at: Date = now()): PushRecord[] {
    const since = at.getTime() - RECENT_DAYS * 24 * 60 * 60 * 1000;
    return listPushes()
        .filter((entry) => new Date(entry.at).getTime() >= since)
        .reverse()
        .slice(0, RECENT_LIMIT);
}

export function pushLine(entry: PushRecord): string {
    const range = `${entry.old === null ? "(new)" : entry.old.slice(0, SHORT_SHA)}..${entry.new.slice(0, SHORT_SHA)}`;
    const issued = entry.by === entry.machine ? `by ${entry.by}` : `for ${entry.by}`;
    const task = entry.task === null ? "" : ` ${entry.task}`;
    const word = entry.word === null ? "" : `, word: "${entry.word}"`;
    return `${entry.at} ${entry.project} ${entry.branch} ${range} ${issued}${task}${word}`;
}

/** Resolve `rev` to a full commit sha in `dir`, or null when it does not name a commit. */
function commitSha(dir: string, rev: string): string | null {
    const result = git(dir, ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`]);
    return result.code === 0 ? result.stdout.trim() : null;
}

/** The refusal for a logged tip that is not what origin's `branch` holds now (`remoteTip` null: origin has none). */
function notOriginsTip(branch: string, remoteTip: string | null, after: string): ToliError {
    const at = remoteTip === null ? "does not exist" : `is at ${remoteTip.slice(0, SHORT_SHA)}`;
    return new ToliError(
        `origin's ${branch} ${at}, not ${after.slice(0, SHORT_SHA)}: pass --branch <the branch you pushed> ` +
            "(and --new <the sha it got>)",
    );
}

/**
 * Refuse to log the checked-out `branch` (no `--branch` given) unless it is what this clone pushed last: its tip must
 * be `after` (what origin's tracking ref holds, or `--new`), and no other origin tracking ref may have a push entry in
 * its reflog at or after the tracking ref's last one. A raw `git push origin <other>` leaves the checked-out branch's
 * tracking ref at an older push of its own, which would otherwise be logged as this push.
 */
function requireCheckedOutPush(dir: string, branch: string, after: string): void {
    const tip = commitSha(dir, "HEAD");
    if (tip !== after) {
        const tipText = tip === null ? "no commit" : `at ${tip.slice(0, SHORT_SHA)}`;
        throw new ToliError(
            `${branch} is ${tipText}, not origin/${branch}'s ${after.slice(0, SHORT_SHA)}: ` +
                "pass --branch <the branch you pushed>",
        );
    }
    const tracking = `refs/remotes/origin/${branch}`;
    const lastPush = new Map<string, number>();
    const reflog = gitOk(dir, [
        "log",
        "--walk-reflogs",
        "--grep-reflog=^update by push$",
        "--date=unix",
        "--format=%gD",
        "--glob=refs/remotes/origin",
    ]);
    for (const selector of reflog.split("\n")) {
        const [, ref, seconds] = /^(.+)@\{(\d+)\}$/.exec(selector) ?? [];
        if (ref === undefined || seconds === undefined) continue;
        lastPush.set(ref, Math.max(lastPush.get(ref) ?? 0, Number(seconds)));
    }
    const own = lastPush.get(tracking) ?? -1;
    const later = [...lastPush].find(([ref, seconds]) => ref !== tracking && seconds >= own);
    if (later !== undefined) {
        throw new ToliError(
            `${later[0].replace("refs/remotes/", "")} got a push from ${dir} at or after origin/${branch}'s last ` +
                `one; the push to log may be that one, not origin/${branch}: pass --branch <the branch you pushed>`,
        );
    }
}

/**
 * `push-log add <project> --branch refs/tags/<name>`: record a raw tag push as `bin/toli push --tag` records one: no
 * old tip (a pushed tag never moves) and, as new, the object origin's ref holds (an annotated tag's own object). The
 * commit `--new` names (default: the local tag) must be the one origin's tag peels to; ls-remote lists an annotated
 * tag's commit only under `<ref>^{}`, so both are asked for.
 */
function addTag(args: Args, project: string, dir: string, ref: string): void {
    const given = args.str("new");
    const after = commitSha(dir, given ?? ref);
    if (after === null) {
        throw new ToliError(
            given === undefined
                ? `${dir} has no tag ${ref.slice(TAG_PREFIX.length)}: pass --new <sha>`
                : `--new ${given} is not a commit in ${dir}`,
        );
    }
    const listed = new Map(
        gitOk(dir, ["ls-remote", "origin", ref, `${ref}^{}`])
            .split("\n")
            .map((line) => line.split("\t"))
            .map(([sha, name]) => [name, sha] as const),
    );
    const object = listed.get(ref) ?? null;
    const commit = listed.get(`${ref}^{}`) ?? object;
    if (object === null || commit !== after) throw notOriginsTip(ref, commit, after);
    const record = appendPush({ project, branch: ref, old: null, new: object, ...pushAttribution(args) });
    out(`push log: ${pushLine(record)}`);
}

/**
 * `push-log add <project> [--branch <b>] [--old <sha>] [--new <sha>] [--by <machine>] [--for <task>] [--word "..."]`:
 * record a push made with raw git. The branch defaults to the clone's current one, and then only when that is what
 * this clone pushed last (requireCheckedOutPush); `--new` to origin's tracking ref (what the push just set), `--old`
 * to that ref's previous reflog entry (none: a new branch). A tracking ref a fetch moved last is refused (a raw refspec
 * push such as `sha:refs/heads/x` moves origin/x, not the current branch), and so is a tip that is not origin's branch
 * head now: the log never names a branch this clone did not push. A `--branch` of `refs/tags/<name>` records a tag
 * push (addTag).
 */
function add(argv: string[]): void {
    const args = new Args(argv, { values: ["branch", "old", "new", "by", "for", "word"] });
    args.maxPositional(1);
    const project = args.pos(0, "project");
    const dir = toliSelfCheckout(project) ?? projectCloneDir(project);
    const given = args.str("branch");
    const branch = given ?? currentBranch(dir);
    if (branch === null) throw new ToliError(`${dir} is on a detached HEAD: pass --branch <branch>`);
    gitOk(dir, ["check-ref-format", "--branch", branch]);
    if (branch.startsWith(TAG_PREFIX)) {
        addTag(args, project, dir, branch);
        return;
    }
    const tracking = `refs/remotes/origin/${branch}`;
    const resolve = (flag: string, fallback: string): string | null => {
        const given = args.str(flag);
        const sha = commitSha(dir, given ?? fallback);
        if (given !== undefined && sha === null) throw new ToliError(`--${flag} ${given} is not a commit in ${dir}`);
        return sha;
    };
    const after = resolve("new", tracking);
    if (after === null) throw new ToliError(`origin/${branch} is not known in ${dir}: pass --new <sha>`);
    const old = resolve("old", `${tracking}@{1}`);
    if (args.str("new") === undefined) {
        const moved = gitOk(dir, ["reflog", "show", "-n1", "--format=%gs", tracking]);
        if (moved !== "update by push") {
            throw new ToliError(
                `origin/${branch} was last updated by a fetch, not a push from ${dir} (reflog: "${moved}"): ` +
                    "pass --branch <the branch you pushed>",
            );
        }
    }
    if (given === undefined) requireCheckedOutPush(dir, branch, after);
    const [remoteTip] = gitOk(dir, ["ls-remote", "origin", `refs/heads/${branch}`]).split("\t");
    if (remoteTip !== after) throw notOriginsTip(branch, remoteTip || null, after);
    const record = appendPush({ project, branch, old, new: after, ...pushAttribution(args) });
    out(`push log: ${pushLine(record)}`);
}

function list(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(0);
    const pushes = listPushes();
    if (args.bool("json")) {
        printJson(pushes.map((entry, index) => ({ number: index + 1, ...entry })));
        return;
    }
    if (pushes.length === 0) {
        out("push log: empty");
        return;
    }
    pushes.forEach((entry, index) => {
        out(`${index + 1}. ${pushLine(entry)}`);
    });
}

/** `push-log remove <n>`: drop the nth entry of `push-log list` (a push logged wrongly); other lines stay verbatim. */
function remove(argv: string[]): void {
    const args = new Args(argv);
    args.maxPositional(1);
    const given = args.pos(0, "n");
    if (!/^[1-9]\d*$/.test(given)) {
        throw new ToliError("usage: toli push-log remove <n> (the entry's number in push-log list)");
    }
    const number = Number(given);
    const lines = logLines();
    const records = lines.filter(({ record }) => record !== null);
    const target = records[number - 1];
    if (target === undefined || target.record === null) {
        const count = records.length;
        throw new ToliError(`no push #${number} in the log (${count} ${count === 1 ? "entry" : "entries"})`);
    }
    const kept = lines.filter((entry) => entry !== target).map(({ line }) => `${line}\n`);
    writeTextAtomic(paths.pushLog(), kept.join(""));
    out(`push log: removed ${number}. ${pushLine(target.record)}`);
}

export function pushLogCommand(argv: string[]): void {
    const [sub, ...rest] = argv;
    switch (sub) {
        case "add":
            add(rest);
            break;
        case "list":
            list(rest);
            break;
        case "remove":
            remove(rest);
            break;
        default:
            throw new ToliError("usage: toli push-log add|list|remove");
    }
}
