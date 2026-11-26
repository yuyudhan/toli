// The files `bin/toli scrub` and doctor's redaction check read: the jawan run logs and session logs toli already knows.
// Run logs (each run record's `logPath` and the `*.log` beside it), the session dir of each run (omp's session logs, as
// recorded in the run), the headless job and lead session dirs under state/, and toli's own `logs/*.log`. A path is
// used only when it lies under toli's root or under a session dir a run record names; symlinks are never followed.
import {
    existsSync,
    lstatSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { paths } from "../core/paths.ts";
import { MASK_PREFIX, type Redactor } from "./redact.ts";
import { ACTIVE, readRunRecords } from "./runs.ts";

/** Session logs sit at most this deep under a session dir (subagent sessions below it). */
const SESSION_DEPTH = 4;
/** A file this large is named in the output and skipped: it is read whole. */
export const MAX_SCRUB_BYTES = 200 * 1024 * 1024;

export type ScrubFiles = { files: string[]; skipped: string[] };

function within(path: string, dir: string): boolean {
    return path === dir || path.startsWith(`${dir}${sep}`);
}

function real(path: string): string | null {
    try {
        return realpathSync(path);
    } catch {
        return null;
    }
}

/** Regular files directly under `dir` ending `.log`, or `.jsonl` files down `depth` levels when `deep`. */
function filesIn(dir: string, deep: boolean, depth = 0): string[] {
    if (!existsSync(dir)) return [];
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
            if (deep && depth < SESSION_DEPTH) found.push(...filesIn(path, deep, depth + 1));
        } else if (entry.isFile() && (deep ? entry.name.endsWith(".jsonl") : entry.name.endsWith(".log")))
            found.push(path);
    }
    return found;
}

/**
 * The files to read: modified at or after `since` (ms since the epoch) when given. Those of a run still active are
 * skipped (its harness may be writing them), named in `skipped`, as is any path outside toli's root and the recorded
 * session dirs.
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
    const files = new Set<string>();
    for (const path of candidates) {
        const resolved = real(path);
        if (resolved === null || !allowed.some((dir) => within(resolved, dir))) continue;
        if (activeDirs.some((dir) => within(path, dir))) continue;
        const stat = lstatSync(path);
        if (!stat.isFile() || (since !== null && stat.mtimeMs < since)) continue;
        files.add(path);
    }
    return { files: [...files].sort(), skipped };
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

/**
 * Replace `path`'s content with `text` (latin1 view of its bytes), keeping its mode and times, unless the file changed
 * since it was read (`size`, `mtimeMs`): a writer appended meanwhile, so nothing is written. True when written.
 */
export function rewriteIfUnchanged(path: string, text: string, size: number, mtimeMs: number): boolean {
    const before = lstatSync(path);
    if (before.size !== size || before.mtimeMs !== mtimeMs) return false;
    const temp = join(dirname(path), `.scrub-${process.pid}-${Date.now()}.tmp`);
    try {
        writeFileSync(temp, Buffer.from(text, "latin1"), { mode: before.mode });
        utimesSync(temp, before.atime, before.mtime);
        const after = lstatSync(path);
        if (after.size !== size || after.mtimeMs !== mtimeMs) return false;
        renameSync(temp, path);
        return true;
    } finally {
        rmSync(temp, { force: true });
    }
}
