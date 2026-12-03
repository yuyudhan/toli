// A `--patch` file written by `git format-patch` (a `--patch-out` patch, a peer jawan's commit) carries its commit's
// message and author. `bin/toli commit toli --patch <file>` without `-m` lands it with them, as `git am` would, but
// through commit.ts's private index: a patch that does not apply is refused and writes nothing, where `git am --3way`
// or `git apply --3way` in the shared checkout leave conflict markers in files every other jawan is testing.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git } from "../core/git.ts";
import { ToliError } from "../core/util.ts";

/** A commit's author identity, as `git commit-tree` takes it from GIT_AUTHOR_NAME, _EMAIL and _DATE. */
export type PatchAuthor = { name: string; email: string; date: string };

/** What one `git format-patch` email says about its commit; `author` is null when the email names none. */
export type PatchMail = { message: string; author: PatchAuthor | null };

/** The first line of each email `git format-patch` writes: `From <commit sha> <fixed date>`. */
const MAIL_START = /^From [0-9a-f]{40} /gm;

/**
 * The message and author of `diff` when it is one `git format-patch` email; null for a plain diff. A file holding
 * several emails is refused: `git apply` would land them as one commit under the first one's message and author.
 */
export function patchMail(dir: string, name: string, diff: string): PatchMail | null {
    const commits = diff.match(MAIL_START)?.length ?? 0;
    if (commits === 0) return null;
    if (commits > 1)
        throw new ToliError(
            `--patch ${name} holds ${commits} commits: land each from its own file (git format-patch writes one per commit)`,
        );
    const scratch = mkdtempSync(join(tmpdir(), "toli-mail-"));
    try {
        const body = join(scratch, "message");
        const parsed = git(dir, ["mailinfo", body, join(scratch, "patch")], diff);
        if (parsed.code !== 0)
            throw new ToliError(
                `git mailinfo could not read --patch ${name}: ${(parsed.stderr || parsed.stdout).trim()}`,
            );
        const headers = new Map<string, string>();
        for (const line of parsed.stdout.split("\n")) {
            const colon = line.indexOf(": ");
            if (colon > 0) headers.set(line.slice(0, colon), line.slice(colon + 2));
        }
        const subject = headers.get("Subject") ?? "";
        const text = readFileSync(body, "utf8").trim();
        const author = headers.get("Author") ?? "";
        const email = headers.get("Email") ?? "";
        return {
            message: text === "" ? subject : `${subject}\n\n${text}`,
            author: author === "" || email === "" ? null : { name: author, email, date: headers.get("Date") ?? "" },
        };
    } finally {
        rmSync(scratch, { recursive: true, force: true });
    }
}
