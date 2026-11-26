// The files `bin/toli scrub` and doctor's redaction check read: the jawan run logs and session files toli already
// knows. Run logs (each run record's `logPath` and the `*.log` beside it), the session dir of each run (omp's session
// logs and its raw bash/eval output files, as recorded in the run), the headless job and lead session dirs under
// state/, and toli's own `logs/*.log`. A path is used only when it lies under toli's root or under a session dir a run
// record names; symlinks are never followed.
import {
    chmodSync,
    existsSync,
    lstatSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { paths } from "../core/paths.ts";
import { MASK_PREFIX, type Redactor } from "./redact.ts";
import { ACTIVE, readRunRecords } from "./runs.ts";
import { liveDirs } from "./scrub-live.ts";

/** Session logs sit at most this deep under a session dir (subagent sessions below it). */
const SESSION_DEPTH = 4;
/** A file this large is named in the output and skipped: it is read whole. */
export const MAX_SCRUB_BYTES = 200 * 1024 * 1024;

export type ScrubFiles = { files: string[]; skipped: string[] };

function within(path: string, dir: string): boolean {
    return path === dir || path.startsWith(`${dir}${sep}`);
}

/**
 * The real path of `path`, or null when it does not exist or is a symlink that cannot be resolved. A regular file
 * that cannot be opened (mode 000) fails realpath on some systems; it is resolved through its parent instead, so it is
 * listed and reported as failed when read, never dropped without a word.
 */
function real(path: string): string | null {
    try {
        return realpathSync(path);
    } catch {
        try {
            if (lstatSync(path).isSymbolicLink()) return null;
            return join(realpathSync(dirname(path)), basename(path));
        } catch {
            return null;
        }
    }
}

/**
 * What omp keeps in a session dir that can hold a command's output: its session logs, and the raw output of `bash` and
 * `eval` calls (`3.bash.log`, `3.eval.log`, `local/3.log`), which it writes before any tool_result hook runs.
 */
function sessionFile(name: string, parent: string): boolean {
    return (
        name.endsWith(".jsonl") ||
        /^\d+\.(?:bash|eval)\.log$/.test(name) ||
        (parent === "local" && /^\d+\.log$/.test(name))
    );
}

/** Regular files directly under `dir` ending `.log`, or, when `deep`, the session files down `depth` levels. */
function filesIn(dir: string, deep: boolean, depth = 0): string[] {
    if (!existsSync(dir)) return [];
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
            if (deep && depth < SESSION_DEPTH) found.push(...filesIn(path, deep, depth + 1));
        } else if (entry.isFile() && (deep ? sessionFile(entry.name, basename(dir)) : entry.name.endsWith(".log")))
            found.push(path);
    }
    return found;
}

/**
 * The files to read, newest first: modified at or after `since` (ms since the epoch) when given. Those of a run, job
 * or lead turn that toli's records show running are skipped (it may be writing them), named in `skipped`, as is any
 * path outside toli's root and the recorded session dirs. A file some other process has open is not found here: only
 * `--apply` asks (src/jawans/open-files.ts).
 */
export function scrubFiles(since: number | null = null): ScrubFiles {
    const root = real(paths.root());
    if (root === null) return { files: [], skipped: [] };
    const candidates: string[] = [];
    const skipped: string[] = [];
    const allowed = [root];
    const activeDirs: string[] = [];
    for (const run of readRunRecords()) {
        const sessions = run.sessionDir ?? join(run.runDir, "session");
        const sessionsReal = real(sessions);
        if (sessionsReal !== null && !within(sessionsReal, root)) allowed.push(sessionsReal);
        if (ACTIVE.includes(run.status)) {
            activeDirs.push(run.runDir, sessions);
            skipped.push(`${run.id} (active)`);
            continue;
        }
        candidates.push(run.logPath, ...filesIn(run.runDir, false), ...filesIn(sessions, true));
    }
    candidates.push(...filesIn(paths.logsDir(), false));
    candidates.push(...filesIn(join(paths.root(), "state", "job-sessions"), true));
    candidates.push(...filesIn(paths.leadSessionsDir(), true));
    for (const live of liveDirs()) {
        activeDirs.push(live.dir);
        skipped.push(live.reason);
    }
    const found = new Map<string, number>();
    for (const path of candidates) {
        const resolved = real(path);
        if (resolved === null || !allowed.some((dir) => within(resolved, dir))) continue;
        if (activeDirs.some((dir) => within(path, dir))) continue;
        const stat = lstatSync(path);
        if (!stat.isFile() || (since !== null && stat.mtimeMs < since)) continue;
        found.set(path, stat.mtimeMs);
    }
    const files = [...found.keys()].sort((a, b) => (found.get(b) ?? 0) - (found.get(a) ?? 0) || a.localeCompare(b));
    return { files, skipped };
}

/** How many masks `text` holds. */
export function maskCount(text: string): number {
    return text.split(MASK_PREFIX).length - 1;
}

/** `text` redacted, as bytes-as-latin1 text in and out so a file that is not UTF-8 is written back byte for byte. */
export function scrubbed(redactor: Redactor, text: string): { text: string; added: number } {
    const result = redactor(text);
    return { text: result, added: result === text ? 0 : maskCount(result) - maskCount(text) };
}

/** What `rewriteWithBackup` did. */
export type Rewrite = "written" | "changed" | "backup-exists" | "open";

/** A scrubbed file's original is kept beside it under this suffix (mode 0600) until the user deletes it. */
export const BACKUP_SUFFIX = ".pre-scrub";

const alreadyExists = (error: unknown): boolean => error instanceof Error && Reflect.get(error, "code") === "EEXIST";

/**
 * Replace `path`'s content with `text` (latin1 view of its bytes), after keeping `original` (the bytes read) beside it
 * as `<path>.pre-scrub`, mode 0600, never over an existing backup. The new content goes through a temp file and a
 * rename, with the file's mode and times. `isOpen` is asked once more just before the rename, since a rename leaves a
 * process that holds the file open writing to a file that has no name. Nothing is written when the file changed since
 * it was read (`size`, `mtimeMs`: a writer appended meanwhile) or is open, and a backup (or temp file) made for a
 * write that did not happen is removed, also when an error ends the attempt (the error then propagates).
 */
export function rewriteWithBackup(
    path: string,
    original: Buffer,
    text: string,
    size: number,
    mtimeMs: number,
    isOpen: () => boolean,
): Rewrite {
    const before = lstatSync(path);
    if (before.size !== size || before.mtimeMs !== mtimeMs) return "changed";
    const backup = `${path}${BACKUP_SUFFIX}`;
    const temp = join(dirname(path), `.scrub-${process.pid}-${Date.now()}.tmp`);
    let written = false;
    try {
        writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
    } catch (error) {
        if (alreadyExists(error)) return "backup-exists";
        rmSync(backup, { force: true });
        throw error;
    }
    try {
        writeFileSync(temp, Buffer.from(text, "latin1"), { mode: before.mode });
        chmodSync(temp, before.mode);
        utimesSync(temp, before.atime, before.mtime);
        utimesSync(backup, before.atime, before.mtime);
        if (isOpen()) return "open";
        const after = lstatSync(path);
        if (after.size !== size || after.mtimeMs !== mtimeMs) return "changed";
        renameSync(temp, path);
        written = true;
        return "written";
    } finally {
        rmSync(temp, { force: true });
        if (!written) rmSync(backup, { force: true });
    }
}
