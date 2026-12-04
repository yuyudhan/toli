// The private index and the refusals of `bin/toli commit` (src/projects/commit.ts): lock files and reverts. The
// secrets scan is in commit-leaks.ts, the project's own hooks in commit-hooks.ts.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { git, gitOk, gitPaths } from "../core/git.ts";
import { type RunResult, run, ToliError } from "../core/util.ts";
import { conflictMarker } from "./commit-conflicts.ts";
import { type Hunk, parseHunks, parseRenames, type Rename } from "./diff-hunks.ts";

/** Recent commits on the branch whose changes a new commit must not undo. */
export const REVERT_WINDOW = 20;
/** A reverted hunk shorter than this (non-whitespace characters, e.g. a lone `}`) is not evidence of a stale file. */
const REVERT_MIN_CHARS = 8;
const LOCK_CHECK_TIMEOUT_MS = 300_000;
const TAIL_LINES = 20;

/** The last lines of a tool's output, quoted in a refusal. */
export function tail(text: string): string {
    return text.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
}

/** The lines of `file` at `rev` (a commit or tree), empty when it has no such file; cached per rev and file. */
type Lines = (rev: string, file: string) => string[];

function fileLines(dir: string): Lines {
    const cache = new Map<string, string[]>();
    return (rev, file) => {
        const key = `${rev}:${file}`;
        let lines = cache.get(key);
        if (lines === undefined) {
            const shown = git(dir, ["cat-file", "blob", key]);
            lines = shown.code === 0 ? shown.stdout.split("\n") : [];
            if (lines.at(-1) === "") lines.pop();
            cache.set(key, lines);
        }
        return lines;
    };
}

/** The two lines around the gap after line `at` (null past either end of the file). */
function around(lines: string[], at: number): [string | null, string | null] {
    return [at >= 1 ? (lines[at - 1] ?? null) : null, lines[at] ?? null];
}

/** The revisions of our diff and theirs, before and after (null before: their commit is a root). */
type Sides = { ours: [string, string]; theirs: [string | null, string] };

/**
 * Whether `ours` undoes `theirs` exactly: it removes what theirs added and adds back what theirs removed, taking the
 * file back along any rename theirs made. A pure insertion or removal undoes theirs only in the same place: the same
 * lines border the gap the block leaves, on our side without it and theirs. Adding a line a recent commit removed
 * elsewhere in the file is a new change.
 */
function reverts(ours: Hunk, theirs: Hunk, lines: Lines, sides: Sides): boolean {
    if (ours.oldFile !== theirs.file || ours.file !== theirs.oldFile) return false;
    const undone = [...theirs.added, ...theirs.removed].join("").replace(/\s/g, "");
    if (undone.length < REVERT_MIN_CHARS) return false;
    if (ours.removed.join("\n") !== theirs.added.join("\n") || ours.added.join("\n") !== theirs.removed.join("\n"))
        return false;
    if (ours.removed.length > 0 && ours.added.length > 0) return true;
    // Pure insertion of ours: the gap is in our parent and their commit; pure removal: our tree and their base.
    const inserting = ours.removed.length === 0;
    const theirRev = inserting ? sides.theirs[1] : sides.theirs[0];
    const ourGap = inserting
        ? around(lines(sides.ours[0], ours.oldFile), ours.oldStart)
        : around(lines(sides.ours[1], ours.file), ours.newStart);
    const theirFile = inserting ? theirs.file : theirs.oldFile;
    const theirGap = around(
        theirRev === null ? [] : lines(theirRev, theirFile),
        inserting ? theirs.newStart : theirs.oldStart,
    );
    return ourGap[0] === theirGap[0] && ourGap[1] === theirGap[1];
}

/**
 * The path of our rename that takes a file back along one of theirs with its whole content as it was before theirs
 * (null: none does). A rename with otherwise unchanged content moves a file rather than reverting the commit that
 * created or last renamed it (T2633); only the exact way back is a revert.
 */
function renamedBack(ours: Rename[], theirs: Rename[], lines: Lines, sides: Sides): string | null {
    const base = sides.theirs[0];
    if (base === null) return null;
    const back = ours.find(
        (rename) =>
            theirs.some((other) => other.from === rename.to && other.to === rename.from) &&
            lines(sides.ours[1], rename.to).join("\n") === lines(base, rename.to).join("\n"),
    );
    return back?.to ?? null;
}

/**
 * The folder name prefix of an attempt's scratch folder in the temporary directory. A commit hook runs in its `tree`
 * folder (staged), whose git directory is its `git` folder (linkStaged); src/fleet/build-place.ts knows that shape.
 */
export const ATTEMPT_PREFIX = "toli-index-";

/** One commit attempt's private temporary index (GIT_INDEX_FILE), built and read without the shared one. */
export class Attempt {
    readonly index: string;
    private readonly scratch: string;
    /** The staged tree's git directory (linkStaged), beside the tree rather than above it: git run in a working tree
     * inside its own git directory reports `--is-inside-git-dir` true, and pre-commit then refuses to run. */
    private readonly gitDir: string;

    constructor(readonly dir: string) {
        this.scratch = mkdtempSync(join(tmpdir(), ATTEMPT_PREFIX));
        this.gitDir = join(this.scratch, "git");
        mkdirSync(this.gitDir);
        this.index = join(this.gitDir, "index");
    }

    /** git with this attempt's private index. */
    git(args: string[], stdin?: string): RunResult {
        return run(["git", "-C", this.dir, ...args], {
            env: { GIT_INDEX_FILE: this.index },
            ...(stdin === undefined ? {} : { stdin }),
        });
    }

    gitOk(args: string[], stdin?: string): string {
        const result = this.git(args, stdin);
        if (result.code !== 0)
            throw new ToliError(`git ${args.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
        return result.stdout.trim();
    }

    /**
     * The private index's files written out under the scratch folder once (git checkout-index), so tools that read
     * files see exactly the tree being committed, including what a merge brings before it reaches the working tree.
     */
    staged(): string {
        const tree = join(this.scratch, "tree");
        if (!existsSync(tree)) this.gitOk(["checkout-index", "--all", `--prefix=${tree}/`]);
        return tree;
    }

    /**
     * Make the staged tree a repository of its own, as a linked worktree is: a scratch folder beside the tree becomes
     * its git directory (`commondir` at the checkout's objects and refs, `index` the private index) and the tree gets a
     * `.git` file pointing at it. Its HEAD is the commit's `parent`, never the checkout's HEAD, so `git diff --cached`
     * there lists exactly the commit's changes whatever branch the checkout is on (`--branch`, `--from`): on `branch`
     * when that branch's tip is `parent`, so a hook still reads the branch it commits on, else detached at `parent`.
     * Git run in the tree with no GIT_* variables (a hook that unsets them) then still finds a repository whose index
     * is the private one. Returns that git directory.
     */
    linkStaged(parent: string, branch: string | null): string {
        const tree = this.staged();
        const ref = `refs/heads/${branch}`;
        const tip = branch === null ? null : this.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
        const onBranch = tip?.code === 0 && tip.stdout.trim() === parent;
        writeFileSync(join(this.gitDir, "HEAD"), onBranch ? `ref: ${ref}\n` : `${parent}\n`);
        writeFileSync(
            join(this.gitDir, "commondir"),
            `${this.gitOk(["rev-parse", "--path-format=absolute", "--git-common-dir"])}\n`,
        );
        writeFileSync(join(tree, ".git"), `gitdir: ${this.gitDir}\n`);
        return this.gitDir;
    }

    /** A path for a scratch file of this attempt, removed with it. */
    file(name: string): string {
        return join(this.scratch, name);
    }

    dispose(): void {
        rmSync(this.scratch, { recursive: true, force: true });
    }
}

/** Whether `file` matches nothing in the working tree or the private index of `attempt`. */
function missing(attempt: Attempt, file: string): boolean {
    return (
        !existsSync(resolve(attempt.dir, file)) &&
        attempt.gitOk(["ls-files", "--cached", "--others", "--", file]) === ""
    );
}

/** `file` without the one pair of matching quotes wrapped around it, or null when it is not wrapped in them. */
function unquoted(file: string): string | null {
    const quote = file[0];
    return file.length > 2 && (quote === '"' || quote === "'") && file.endsWith(quote) ? file.slice(1, -1) : null;
}

/**
 * The named paths that match nothing in the working tree or the private index, which `git add` cannot stage. Each is
 * already absent from the merge result in the private index, so leaving it unstaged records it as deleted; that holds
 * only for a path the merge conflicts on or changes (resolved by deleting it). Any other such path is refused, and a
 * refused one whose name is a real path wrapped in literal quotes (a shell keeps quotes that come out of `$(...)` or a
 * variable) is named with its unquoted form.
 */
export function absentPaths(
    attempt: Attempt,
    named: string[],
    merge: { ref: string; conflicts: string[]; files: string[] } | null,
): string[] {
    const absent = named.filter((file) => missing(attempt, file));
    const unrelated = absent.filter(
        (file) => merge === null || (!merge.conflicts.includes(file) && !merge.files.includes(file)),
    );
    if (unrelated.length > 0) {
        const quoted = unrelated.flatMap((file) => {
            const bare = unquoted(file);
            return bare === null || missing(attempt, bare) ? [] : [bare];
        });
        throw new ToliError(
            `refusing: ${unrelated.join(", ")} not in the working tree or the commit` +
                (merge === null ? "" : `, and not among the paths merging ${merge.ref} conflicts on or changes`) +
                (quoted.length === 0
                    ? ""
                    : `; ${quoted.length} of them hold literal quote characters around a real path (a shell keeps quotes that come out of $(...) or a variable): name them without the quotes: -- ${quoted.join(" ")}`) +
                "; nothing was committed. Check the path",
        );
    }
    return absent;
}

/** A lock file the package manager regenerates: checked by `checkLockFiles`, never merged by hand. */
export function isLockFile(file: string): boolean {
    const name = basename(file);
    return name === "Cargo.lock" || name === "bun.lock";
}

/**
 * Refuse a staged Cargo.lock or bun.lock that does not parse (and a Cargo.lock that cargo rejects in the staged tree).
 * `merge`: the merged ref and the files it changes that the commit leaves as merged; a refused lock file among them
 * is the merge's own text, so the refusal says how to land a fixed one in the merge commit.
 */
export function checkLockFiles(
    attempt: Attempt,
    files: string[],
    merge: { ref: string; untouched: string[] } | null = null,
): void {
    for (const file of files) {
        if (!isLockFile(file)) continue;
        const fix =
            merge?.untouched.includes(file) === true
                ? `\n${file} is as merging ${merge.ref} left it: regenerate it in the working tree and name the fixed lock file: -- ${file} (it lands in the merge commit, listed in a Merge-amended: trailer)`
                : "";
        const name = basename(file);
        const staged = attempt.git(["show", `:${file}`]);
        if (staged.code !== 0) continue; // deleted in this commit
        const blob = staged.stdout;
        try {
            const marker = conflictMarker(blob);
            if (marker !== null) throw new Error(`merge conflict marker ${marker}`);
            if (name === "bun.lock") {
                const parsed: unknown = Bun.JSONC.parse(blob);
                if (typeof parsed !== "object" || parsed === null || !("lockfileVersion" in parsed))
                    throw new Error("no lockfileVersion");
            } else {
                // Bun.TOML.parse stops quietly at some invalid lines: every [[package]] must come through.
                const parsed: unknown = Bun.TOML.parse(blob);
                const packages =
                    typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "package") : undefined;
                const headers = blob.match(/^\[\[package\]\]\s*$/gm)?.length ?? 0;
                if ((Array.isArray(packages) ? packages.length : 0) !== headers)
                    throw new Error(
                        `${headers} [[package]] entries, ${Array.isArray(packages) ? packages.length : 0} parsed`,
                    );
            }
        } catch (error) {
            throw new ToliError(
                `refusing: the staged ${file} does not parse (${error instanceof Error ? error.message : String(error)}); ` +
                    `regenerate it (cargo generate-lockfile / bun install) instead of merging it by hand${fix}`,
            );
        }
        if (name !== "Cargo.lock") continue;
        // cargo reads files: check the staged tree, which holds the crates a merge adds before the working tree does.
        const cargo = run(["cargo", "metadata", "--locked", "--format-version", "1"], {
            cwd: dirname(join(attempt.staged(), file)),
            timeoutMs: LOCK_CHECK_TIMEOUT_MS,
        });
        // 127: no cargo on PATH, or toli's cargo shim found no real cargo after it on PATH.
        if (cargo.code === 127)
            throw new ToliError(
                `refusing: cargo not found on PATH, so the staged ${file} cannot be checked (cargo metadata --locked); ` +
                    `install Rust (rustup) or put cargo's folder on PATH. PATH: ${process.env.PATH ?? ""}`,
            );
        if (cargo.code !== 0)
            throw new ToliError(
                `refusing: cargo metadata --locked rejects the staged ${file}:\n${tail(cargo.stderr)}${fix}`,
            );
    }
}

/**
 * Refuse when the change to `files` exactly undoes a hunk of one of the last REVERT_WINDOW commits, or renames a file
 * back along one of their renames with its content as it was before. Both sides are read with renames found, so a
 * moved file is its content change, not the deletion of what an earlier commit added (T2633). `files` are the
 * committer's own changes (both paths of a rename): the files a clean merge brings (unchanged on top of the merge
 * result) are never passed in. `brought`: the merged ref's own hunks (merge base to ref); a hunk of ours equal to one
 * of them is the ref's change, taken as it is in a resolved conflict, so it is not checked.
 */
export function checkReverts(
    dir: string,
    parent: string,
    tree: string,
    files: string[],
    allowed: string[],
    brought: Hunk[] = [],
): void {
    if (files.length === 0) return;
    const diff = ["-U0", "--no-color", "--no-ext-diff", "--find-renames"];
    const ourDiff = gitOk(dir, ["diff", ...diff, parent, tree, "--", ...files]);
    const ourRenames = parseRenames(ourDiff);
    const ours = parseHunks(ourDiff).filter(
        (hunk) =>
            !brought.some(
                (other) =>
                    other.file === hunk.file &&
                    other.oldFile === hunk.oldFile &&
                    other.removed.join("\n") === hunk.removed.join("\n") &&
                    other.added.join("\n") === hunk.added.join("\n"),
            ),
    );
    if (ours.length === 0 && ourRenames.length === 0) return;
    const recent = gitOk(dir, ["log", `-${REVERT_WINDOW}`, "--format=%H", parent, "--", ...files])
        .split("\n")
        .filter(Boolean);
    const lines = fileLines(dir);
    for (const commit of recent) {
        if (allowed.some((prefix) => commit.startsWith(prefix))) continue;
        const found = git(dir, ["rev-parse", "--verify", "--quiet", `${commit}^1`]);
        const base = found.code === 0 ? found.stdout.trim() : null;
        const theirDiff = gitOk(
            dir,
            base === null
                ? ["show", ...diff, "--format=", commit, "--", ...files]
                : ["diff", ...diff, base, commit, "--", ...files],
        );
        const theirs = parseHunks(theirDiff);
        const sides = { ours: [parent, tree], theirs: [base, commit] } satisfies Sides;
        const file =
            ours.find((hunk) => theirs.some((other) => reverts(hunk, other, lines, sides)))?.file ??
            renamedBack(ourRenames, parseRenames(theirDiff), lines, sides);
        if (file === null) continue;
        const subject = gitOk(dir, ["log", "-1", "--format=%h %s", commit]);
        throw new ToliError(
            `refusing: this commit would revert ${file} lines from ${subject} (one of the last ${REVERT_WINDOW} commits). ` +
                "The file is probably stale: re-read it, re-apply your change on top, and commit again. " +
                `If undoing that change is the point, pass --allow-revert ${commit.slice(0, 12)}.`,
        );
    }
}

/** The files `git apply` names as refused in its stderr (one `error: <file>: <reason>` line per file it refused). */
const REFUSED_FILE = /^error: (.+): (?:patch does not apply|does not exist in index|already exists in index)$/gm;

/**
 * Apply each `--patch` diff to the attempt's index in order, naming one that fails and every file it does not apply
 * to; returns every file they change, both sides of a rename (T2362: `git apply --numstat` names only a rename's new
 * path, so its old file stayed in the working tree). Read from the index itself, before and after each diff. A refusal
 * writes nothing outside the private index: no `--3way`, so no conflict ever reaches the shared index or working tree.
 */
export function applyPatches(attempt: Attempt, patches: { name: string; diff: string }[]): string[] {
    return patches.flatMap((patch) => {
        const before = attempt.gitOk(["write-tree"]);
        const applied = attempt.git(["apply", "--cached", "-"], patch.diff);
        if (applied.code !== 0) {
            const detail = (applied.stderr || applied.stdout).trim();
            const files = [...new Set([...detail.matchAll(REFUSED_FILE)].map((match) => match[1]))];
            throw new ToliError(
                `--patch ${patch.name} does not apply${files.length > 0 ? ` to ${files.join(", ")}` : ""}; nothing was committed and no file was written:\n${detail}`,
            );
        }
        const after = attempt.gitOk(["write-tree"]);
        return gitPaths(attempt.dir, ["diff", "--name-only", "-z", "--no-renames", before, after]);
    });
}
