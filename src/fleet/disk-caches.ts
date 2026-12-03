// Machine-wide caches the disk keeper (src/fleet/disk.ts) shrinks after project build output: sccache's local cache
// down to capacity.sccacheCapGB (or its own cap, when that is lower), Go's build cache whole unless a go build, a held
// heavy-build slot, a running gate or a jawan working in a Go project is live and, as its last resort, Playwright's
// downloaded browsers. Docker has its own file (docker-prune.ts).
import { type Dirent, existsSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { platform, run, ToliError } from "../core/util.ts";
import { GO_TOOL, procGoBuilds } from "./disk-proc.ts";
import { cacheFiles, jawanHolders, real, sizeGB } from "./disk-scan.ts";
import { heldBuilds } from "./live-builds.ts";

const GIB = 1024 ** 3;

/** A cache size for the keeper's lines: GiB from 1 GiB up, else MiB. */
function size(bytes: number): string {
    return bytes >= GIB ? `${(bytes / GIB).toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

/** A browser build Playwright downloaded (`chromium-1140`, `chromium_headless_shell-1155`, `ffmpeg-1010`, ...). */
const PLAYWRIGHT_BUILD = /^[a-z][a-z_-]*-\d+$/;

/**
 * Playwright's downloaded browser builds, each one folder (`playwright install` downloads them again): from
 * PLAYWRIGHT_BROWSERS_PATH, else the platform's cache folder. Only folders named like a browser build, so a
 * PLAYWRIGHT_BROWSERS_PATH pointing somewhere shared loses nothing else. `0` keeps them in node_modules: none here.
 */
export function playwrightBrowsers(): string[] {
    const configured = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (configured === "0") return [];
    const dir =
        configured !== undefined && configured !== ""
            ? configured
            : process.platform === "darwin"
              ? join(homedir(), "Library", "Caches", "ms-playwright")
              : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright");
    try {
        return readdirSync(dir, { withFileTypes: true })
            .filter((entry) => entry.isDirectory() && PLAYWRIGHT_BUILD.test(entry.name))
            .map((entry) => join(dir, entry.name));
    } catch {
        return [];
    }
}

export type SccacheStats = { dir: string; bytes: number; maxBytes: number };

const UNIT_BYTES: Record<string, number> = {
    bytes: 1,
    B: 1,
    KiB: 1024,
    MiB: 1024 ** 2,
    GiB: 1024 ** 3,
    TiB: 1024 ** 4,
    kB: 1000,
    KB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
};

export function parseSize(text: string | undefined): number | null {
    const match = /^([\d.]+)\s*(\w+)$/.exec(text?.trim() ?? "");
    const unit = match?.[2] === undefined ? undefined : UNIT_BYTES[match[2]];
    if (match?.[1] === undefined || unit === undefined) return null;
    return Number(match[1]) * unit;
}

/** Local-disk cache directory, size and cap from `sccache --show-stats`; null for other backends or odd output. */
export function parseSccacheStats(text: string): SccacheStats | null {
    const dir = /^Cache location\s+Local disk:\s+"(.+)"\s*$/m.exec(text)?.[1];
    const bytes = parseSize(/^Cache size\s+(.+)$/m.exec(text)?.[1]);
    const maxBytes = parseSize(/^Max cache size\s+(.+)$/m.exec(text)?.[1]);
    if (dir === undefined || bytes === null || maxBytes === null) return null;
    return { dir, bytes, maxBytes };
}

/** Default cap (GB) the disk keeper trims sccache's local cache to when free disk is under its floor. */
export const DEFAULT_SCCACHE_CAP_GB = 10;

/** `capacity.sccacheCapGB`: what sccache's local cache is trimmed to under the floor, when under its own cap. */
export function sccacheCapGB(machine: Machine): number {
    const raw: unknown = machine.capacity?.sccacheCapGB;
    if (raw === undefined) return DEFAULT_SCCACHE_CAP_GB;
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0)
        throw new ToliError("config/machine.json capacity.sccacheCapGB must be a positive number");
    return raw;
}

/**
 * capacity.sccacheCapGB in GB; when it is invalid, says so and returns Infinity, so sccache keeps to its own cap.
 */
export function sccacheCap(machine: Machine, say: (line: string) => void): number {
    try {
        return sccacheCapGB(machine);
    } catch (error) {
        say(`sccache: ${error instanceof Error ? error.message : String(error)}; keeping to its own cap only`);
        return Number.POSITIVE_INFINITY;
    }
}

/**
 * When sccache's local cache is over `capGB` or its own cap, whichever is lower, delete its oldest entries until it is
 * back under. sccache treats a missing entry as a cache miss, so running builds are unaffected. Returns the GB freed
 * (or, in a dry run, that would be).
 */
export function trimSccache(dryRun: boolean, capGB: number, say: (line: string) => void): number {
    const result = run(["sccache", "--show-stats"], { timeoutMs: 30_000 });
    if (result.code !== 0) {
        if (result.code !== 127) say(`sccache: skipped (show-stats exit ${result.code})`);
        return 0;
    }
    const stats = parseSccacheStats(result.stdout);
    if (stats === null) {
        say("sccache: skipped (no local disk cache in its stats)");
        return 0;
    }
    const limit = Math.min(stats.maxBytes, capGB * GIB);
    const cap =
        limit < stats.maxBytes
            ? `cap ${size(limit)}: capacity.sccacheCapGB; its own ${size(stats.maxBytes)}`
            : `cap ${size(stats.maxBytes)}`;
    if (stats.bytes <= limit) {
        say(`sccache: ${size(stats.bytes)} is within its ${cap}`);
        return 0;
    }
    const { removed, total } = trimOldest(stats.dir, limit, dryRun);
    say(
        `${dryRun ? "would trim" : "trimmed"} sccache ${stats.dir}: ${removed} oldest entries, ${size(stats.bytes)} -> ${size(total)} (${cap})`,
    );
    return Math.max(0, stats.bytes - total) / GIB;
}

/**
 * Why Go's build cache must stay now: a go command or go toolchain tool of this account running (`<name> (pid N) is
 * running`), the process list unreadable, a held heavy-build slot or running gate (`<label> is live`), or a jawan
 * working in a Go project (goProjectJawan), whose build may run its next go command any moment; null when no go build
 * is live.
 */
function liveGoBuild(): string | null {
    const running = runningGoBuild();
    if (running !== null) return running;
    const held = heldBuilds()[0];
    return held === undefined ? goProjectJawan() : `${held.label} is live`;
}

/** A go command or go toolchain tool of this account running now, or the process list unreadable; else null. */
function runningGoBuild(): string | null {
    if (platform() === "linux") {
        const build = procGoBuilds()[0];
        return build === undefined ? null : `${build.name} (pid ${build.pid}) is running`;
    }
    const listed = run(["ps", "-axww", "-o", "pid=,uid=,comm="], { timeoutMs: 30_000 });
    if (listed.code !== 0) return `ps exit ${listed.code}: cannot tell whether a go build runs`;
    const uid = String(process.getuid?.() ?? -1);
    for (const line of listed.stdout.split("\n")) {
        const [, pid = "", owner = "", program = ""] = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line) ?? [];
        if (owner === uid && (basename(program) === "go" || GO_TOOL.test(program)))
            return `${basename(program)} (pid ${pid}) is running`;
    }
    return null;
}

/** Folders a search for a Go module never descends into: build output, dependencies and vendored code. */
const NOT_GO_SOURCE: Record<string, true> = { node_modules: true, target: true, dist: true, vendor: true };

/** How many folder levels below a checkout a Go module is looked for (gopro's are at `backend/<service>/go.mod`). */
const GO_MODULE_DEPTH = 3;

/** A folder below `dir`, at most `depth` levels down and never a hidden or NOT_GO_SOURCE one, holds go.mod. */
function goModuleBelow(dir: string, depth: number): boolean {
    if (depth === 0) return false;
    let entries: Dirent[];
    try {
        entries = readdirSync(dir, { withFileTypes: true });
    } catch {
        return false;
    }
    for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || NOT_GO_SOURCE[entry.name] === true) continue;
        const child = join(dir, entry.name);
        if (existsSync(join(child, "go.mod")) || goModuleBelow(child, depth - 1)) return true;
    }
    return false;
}

/** `dir` is in a Go project: it or a folder above it holds go.mod or go.work, or a folder below it holds go.mod. */
function goProject(dir: string): boolean {
    for (let at = dir; ; at = dirname(at)) {
        if (existsSync(join(at, "go.mod")) || existsSync(join(at, "go.work"))) return true;
        if (dirname(at) === at) break;
    }
    return goModuleBelow(dir, GO_MODULE_DEPTH);
}

/**
 * A jawan working in a Go project (T1424), as the keeper's checkouts are held (jawanHolders): a running jawan whose
 * folder or project's main clone is one, or a live native jawan whose task worktree is, `<dir>, a Go project: <why>`;
 * null when none is. A jawan runs its go steps one after another, so between two of them no go process is live, and
 * a cache cleaned then fails the next step (`open ~/.cache/go-build/...: no such file or directory`).
 */
function goProjectJawan(): string | null {
    const { runs, tasks } = jawanHolders();
    const work = [
        ...runs.flatMap((entry) => [
            { dir: entry.cwd, why: `jawan ${entry.id} works in it` },
            ...(entry.project === null
                ? []
                : [{ dir: real(paths.projectDir(entry.project)), why: `jawan ${entry.id} works on ${entry.project}` }]),
        ]),
        ...tasks.map((task) => ({ dir: task.path, why: task.why })),
    ];
    const checked = new Map<string, boolean>();
    for (const { dir, why } of work) {
        const go = checked.get(dir) ?? goProject(dir);
        checked.set(dir, go);
        if (go) return `${dir}, a Go project: ${why}`;
    }
    return null;
}

/**
 * Under this, Go's build cache is left alone: an emptied cache (its 256 subfolders, recreated by any go command, and a
 * few files) frees nothing worth a `go clean -cache` on every tick under the floor (T1131).
 */
const GO_CACHE_MIN_BYTES = 8 * 1024 ** 2;

/**
 * Delete Go's build cache whole with `go clean -cache` (go rebuilds what it needs), unless a go build of this account
 * is live, a heavy-build slot is held, a gate runs, a jawan works in a Go project or the cache holds under
 * GO_CACHE_MIN_BYTES. A machine without go says nothing. Returns the GB freed (or, in a dry run, that would be).
 */
export function cleanGoCache(dryRun: boolean, say: (line: string) => void): number {
    const located = run(["go", "env", "GOCACHE"], { timeoutMs: 30_000 });
    if (located.code !== 0) {
        if (located.code !== 127) say(`go build cache: skipped (go env exit ${located.code})`);
        return 0;
    }
    const dir = located.stdout.trim();
    if (!isAbsolute(dir) || !existsSync(dir)) {
        say(`go build cache: skipped (no cache folder: GOCACHE ${dir === "" ? "unset" : dir})`);
        return 0;
    }
    const live = liveGoBuild();
    if (live !== null) {
        say(`go build cache: skipped (${live})`);
        return 0;
    }
    const freedGB = sizeGB(dir);
    if (freedGB * GIB < GO_CACHE_MIN_BYTES) {
        say(`go build cache: skipped (${dir} holds ${size(freedGB * GIB)}, under ${size(GO_CACHE_MIN_BYTES)})`);
        return 0;
    }
    if (!dryRun) {
        const cleaned = run(["go", "clean", "-cache"], { timeoutMs: 600_000 });
        if (cleaned.code !== 0) {
            const why = cleaned.timedOut ? "timed out" : `exit ${cleaned.code}`;
            say(`go build cache: go clean -cache failed (${why}): ${cleaned.stderr.trim().split("\n")[0] ?? ""}`);
            return 0;
        }
    }
    say(`${dryRun ? "would clean" : "cleaned"} go build cache ${dir} (go clean -cache): ${size(freedGB * GIB)}`);
    return freedGB;
}

/**
 * The keeper's step 4: sccache trimmed to its cap, then Go's build cache cleaned, each only while free disk is not yet
 * `enough()`; `freed` gets the GB each step freed (or, in a dry run, would).
 */
export function shrinkCompilerCaches(
    keeper: { machine: Machine; dryRun: boolean; enough: () => boolean; say: (line: string) => void },
    freed: (freedGB: number) => void,
): void {
    const { machine, dryRun, enough, say } = keeper;
    if (!enough()) freed(trimSccache(dryRun, sccacheCap(machine, say), say));
    if (!enough()) freed(cleanGoCache(dryRun, say));
}

/**
 * Delete the files under `dir`, oldest mtime first (the order sccache rebuilds its LRU from when its server starts),
 * until the rest total at most `limitBytes`; a dry run only counts them. Returns how many went and the bytes left.
 */
export function trimOldest(dir: string, limitBytes: number, dryRun: boolean): { removed: number; total: number } {
    const files = cacheFiles(dir).sort((a, b) => a.mtimeMs - b.mtimeMs);
    let total = files.reduce((sum, file) => sum + file.bytes, 0);
    let removed = 0;
    for (const file of files) {
        if (total <= limitBytes) break;
        if (!dryRun) rmSync(file.path, { force: true });
        total -= file.bytes;
        removed += 1;
    }
    return { removed, total };
}
