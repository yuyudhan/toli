// `bin/toli commit toli --patch-out <file> [--onto <ref> [--fetch]]` (see commit.ts): the commit `bin/toli commit`
// would build, in a private object directory, written as `git format-patch` text for the development machine, which
// lands it with `bin/toli commit toli --patch`. It is built on HEAD, or with `--onto` on another commit with the named
// paths' change against HEAD carried onto it (carryChange, commit-from.ts); no branch, index, working tree or runtime
// moves.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { currentBranch, git, gitOk, headSha, resolveSha } from "../core/git.ts";
import { out, ToliError } from "../core/util.ts";
import type { CommitRequest } from "./commit.ts";
import { buildCommit } from "./commit-build.ts";
import { carryChange } from "./commit-from.ts";

/**
 * A commit built for export: `patch` is its `git format-patch` text on `parent`, which `base` names (HEAD, or the
 * `--onto` ref); no ref, index or working tree moved.
 */
export type PatchExport = { sha: string; parent: string; base: string; files: string[]; patch: string };

/** The commit `--onto` names: `sha`, and `label` as the user wrote it, for messages. */
export type PatchBase = { sha: string; label: string };

/**
 * The `--onto <ref>` commit in `dir`. With `fetch`, `<ref>` is a branch on origin first fetched into
 * refs/toli/<ref> (a release install fetches only its tag, so `git fetch origin develop` alone lands in FETCH_HEAD);
 * that ref is outside refs/heads, so the install still has no branch. Refuses a ref that names no commit.
 */
export function patchBase(dir: string, ref: string, fetch: boolean): PatchBase {
    if (!fetch) {
        const sha = resolveSha(dir, ref);
        if (sha === null)
            throw new ToliError(
                `refusing: --onto "${ref}" names no commit here; for origin's branch "${ref}" (a release install has ` +
                    `none locally) add --fetch, which fetches it into refs/toli/${ref}`,
            );
        return { sha, label: ref };
    }
    const valid = git(dir, ["check-ref-format", `refs/heads/${ref}`]);
    if (valid.code !== 0) throw new ToliError(`refusing: --onto "${ref}" with --fetch is not a branch name`);
    const fetched = git(dir, [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-write-fetch-head",
        "origin",
        `+refs/heads/${ref}:refs/toli/${ref}`,
    ]);
    if (fetched.code !== 0)
        throw new ToliError(
            `refusing: git fetch origin ${ref} failed; nothing was written: ${(fetched.stderr || fetched.stdout).trim()}`,
        );
    return { sha: headSha(dir, `refs/toli/${ref}`), label: ref };
}

/**
 * Build the commit for the named paths and/or patch hunks on HEAD (a branch tip or a detached release tag), or on
 * `onto` (patchBase) with the named paths' working-tree change against HEAD carried onto it (carryChange: refused,
 * naming the files, when it does not apply there), and return it as `git format-patch` text, writing nothing to the
 * checkout: no ref moves, and every object git writes goes to a private object directory (the checkout's own is an
 * alternate, read only) that is removed afterwards. All the usual checks and hooks run on the commit's own tree and
 * the revert guard on its parent's history. `--merge` has no patch form and is refused.
 */
export function exportPatch(request: CommitRequest, onto?: PatchBase): PatchExport {
    if (request.merge !== undefined || request.resolved === true)
        throw new ToliError("--patch-out cannot carry a merge: a patch is one commit on HEAD");
    if (request.paths.length === 0 && (request.patches ?? []).length === 0)
        throw new ToliError(
            'a patch needs paths after -- or --patch <file>: toli commit toli --patch-out <file> -m "..." -- <path>...',
        );
    const { dir } = request;
    const head = headSha(dir);
    const base = onto ?? { sha: head, label: "HEAD" };
    const objects = gitOk(dir, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
    const scratch = mkdtempSync(join(tmpdir(), "toli-patch-"));
    mkdirSync(join(scratch, "objects"));
    const saved = {
        directory: process.env.GIT_OBJECT_DIRECTORY,
        alternates: process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
    };
    process.env.GIT_OBJECT_DIRECTORY = join(scratch, "objects");
    process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = [objects, saved.alternates].filter(Boolean).join(delimiter);
    try {
        // On HEAD the hooks see the checkout's branch; on another base, HEAD detached at it (as --from).
        const { sha, files } =
            base.sha === head
                ? buildCommit(request, head, "HEAD", false, currentBranch(dir))
                : buildCommit(carryChange(request, head, base, "--onto"), base.sha, base.label, false, null);
        const patch = gitOk(dir, ["format-patch", "--stdout", "--no-signature", "-1", sha]);
        return { sha, parent: base.sha, base: base.label, files, patch: `${patch}\n` };
    } finally {
        for (const [key, value] of [
            ["GIT_OBJECT_DIRECTORY", saved.directory],
            ["GIT_ALTERNATE_OBJECT_DIRECTORIES", saved.alternates],
        ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(scratch, { recursive: true, force: true });
    }
}

/** Write `exported` to `file` and its sha256 (`sha256sum` format) to `<file>.sha256`, and say what was written. */
export function writePatch(exported: PatchExport, file: string): void {
    const sha256 = createHash("sha256").update(exported.patch).digest("hex");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, exported.patch);
    writeFileSync(`${file}.sha256`, `${sha256}  ${basename(file)}\n`);
    out(`patch: ${file}`);
    out(`sha256: ${sha256}`);
    out(
        `on: ${exported.parent.slice(0, 12)} (${exported.base}; ${exported.files.length} files: ${exported.files.join(", ")})`,
    );
    out(
        "nothing was committed: HEAD, the branches and the runtime are unchanged; land it on develop with bin/toli commit toli --patch <file>",
    );
}
