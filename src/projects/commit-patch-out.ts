// `bin/toli commit toli --patch-out <file>` (see commit.ts): the commit built on HEAD in a private object directory,
// written as `git format-patch` text for the development machine, which lands it with `bin/toli commit toli --patch`.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { currentBranch, gitOk, headSha } from "../core/git.ts";
import { out, ToliError } from "../core/util.ts";
import type { CommitRequest } from "./commit.ts";
import { buildCommit } from "./commit-build.ts";

/** A commit built for export: `patch` is its `git format-patch` text; no ref, index or working tree moved. */
export type PatchExport = { sha: string; parent: string; files: string[]; patch: string };

/**
 * Build the commit for the named paths and/or patch hunks on HEAD (a branch tip or a detached release tag) and
 * return it as `git format-patch` text, writing nothing to the checkout: no ref moves, and every object git writes
 * goes to a private object directory (the checkout's own is an alternate, read only) that is removed afterwards. All
 * the usual checks run. `--merge` has no patch form and is refused.
 */
export function exportPatch(request: CommitRequest): PatchExport {
    if (request.merge !== undefined || request.resolved === true)
        throw new ToliError("--patch-out cannot carry a merge: a patch is one commit on HEAD");
    if (request.paths.length === 0 && (request.patches ?? []).length === 0)
        throw new ToliError(
            'a patch needs paths after -- or --patch <file>: toli commit toli --patch-out <file> -m "..." -- <path>...',
        );
    const { dir } = request;
    const parent = headSha(dir);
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
        const { sha, files } = buildCommit(request, parent, "HEAD", false, currentBranch(dir));
        const patch = gitOk(dir, ["format-patch", "--stdout", "--no-signature", "-1", sha]);
        return { sha, parent, files, patch: `${patch}\n` };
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
    out(`on: ${exported.parent.slice(0, 12)} (${exported.files.length} files: ${exported.files.join(", ")})`);
    out(
        "nothing was committed: HEAD, the branches and the runtime are unchanged; land it on develop with bin/toli commit toli --patch <file>",
    );
}
