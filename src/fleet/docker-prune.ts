// The disk keeper's Docker prunes (src/fleet/disk.ts), never volumes or containers (idle build-output volumes go only
// under the emergency level, in step 5: docker-volumes.ts):
//   - step 1, first of all: Docker's build cache, whole (`docker builder prune -af`), whenever the keeper runs under
//     the floor and the cache holds anything. Nothing on disk refers to it and the next build refills what it needs, so
//     it goes before any checkout's build output (T1293: runs that stopped at the floor after sweeping targets never
//     reached step 3, and the cache grew to 35.9 GB). A dry run reports its size instead (`docker system df`);
//   - step 3: images no container uses. Above the emergency level only dangling images go (`docker image prune -f`);
//     under it every image no container uses (`-af`), since by then free space matters more than a later pull. It
//     runs at most once per DOCKER_PRUNE_MIN_INTERVAL_MS; after a run that reclaimed 0 B it waits until free disk has
//     dropped DOCKER_PRUNE_FREE_DROP_GB below its level then, or DOCKER_PRUNE_IDLE_RETRY_MS has passed, so a minute
//     tick under the floor with nothing left to reclaim no longer wipes images every minute.
// A prune deletes what a pull or build in flight has fetched but not yet tagged or started, so neither runs while a
// `docker pull`, `build`, `buildx`, `compose up` or `load` runs (a process on this machine).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { paths } from "../core/paths.ts";
import { now, run } from "../core/util.ts";
import { parseSize } from "./disk-caches.ts";
import { GIB } from "./disk-state.ts";

const DOCKER_PRUNE_TIMEOUT_MS = 30 * 60_000;
/** `docker system df` sizes every volume too, which takes a while on a big one. */
const DOCKER_DF_TIMEOUT_MS = 600_000;
/** The `Total:` (builder) or `Total reclaimed space:` (image) line of a prune's output. */
const RECLAIMED = /Total(?: reclaimed space)?:\s*(.+)$/im;
const BUILDER_PRUNE = ["builder", "prune", "-af"];
export const DOCKER_PRUNE_MIN_INTERVAL_MS = 30 * 60_000;
export const DOCKER_PRUNE_IDLE_RETRY_MS = 6 * 3_600_000;
export const DOCKER_PRUNE_FREE_DROP_GB = 1;

/** The last real prune: when, free disk before it, and the bytes it reclaimed (null when unknown: a step failed). */
export type DockerPruneState = { atMs: number; freeGB: number; reclaimedBytes: number | null };

export type DockerPruneInput = {
    /** A pull or build in flight (see dockerBusy), or null. */
    busy: string | null;
    last: DockerPruneState | null;
    nowMs: number;
    freeGB: number;
};

/** Why Docker must not be pruned now, or null when a prune is due. */
export function dockerPruneSkip(input: DockerPruneInput): string | null {
    if (input.busy !== null) return `${input.busy} is running; pruning now would delete what it fetched`;
    const last = input.last;
    if (last === null || last.atMs > input.nowMs) return null;
    const elapsed = input.nowMs - last.atMs;
    const minutes = Math.floor(elapsed / 60_000);
    if (elapsed < DOCKER_PRUNE_MIN_INTERVAL_MS)
        return `pruned ${minutes} min ago, at most once per ${DOCKER_PRUNE_MIN_INTERVAL_MS / 60_000} min`;
    const dropTo = last.freeGB - DOCKER_PRUNE_FREE_DROP_GB;
    if (last.reclaimedBytes === 0 && elapsed < DOCKER_PRUNE_IDLE_RETRY_MS && input.freeGB > dropTo)
        return `the prune ${minutes} min ago reclaimed 0 B; waiting for free space under ${dropTo.toFixed(1)} GB (now ${input.freeGB.toFixed(1)} GB) or ${DOCKER_PRUNE_IDLE_RETRY_MS / 3_600_000} h`;
    return null;
}

const DOCKER_PROGRAMS: Record<string, true> = { docker: true, "docker-compose": true, "docker-buildx": true };
const BUSY_WORDS: Record<string, true> = { pull: true, build: true, buildx: true, up: true, load: true };

/** A `docker pull`/`build`/`buildx`/`compose up`/`load` command line, from `ps` lines `<pid> <args>`; else null. */
export function dockerBusyFrom(psOutput: string, selfPid: number): string | null {
    for (const line of psOutput.split("\n")) {
        const match = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
        const pid = match?.[1];
        const args = match?.[2];
        if (pid === undefined || args === undefined || Number(pid) === selfPid) continue;
        const words = args.split(/\s+/);
        if (!Object.hasOwn(DOCKER_PROGRAMS, basename(words[0] ?? ""))) continue;
        if (words.slice(1).some((word) => Object.hasOwn(BUSY_WORDS, word)))
            return `pid ${pid} \`${args.length > 80 ? `${args.slice(0, 80)}...` : args}\``;
    }
    return null;
}

/** A pull or build running on this machine now, or null (also when `ps` cannot be read: a full disk keeps freeing). */
export function dockerBusy(): string | null {
    const listed = run(["ps", "-axww", "-o", "pid=,args="], { timeoutMs: 30_000 });
    return listed.code === 0 ? dockerBusyFrom(listed.stdout, process.pid) : null;
}

/** Docker's build cache as `docker system df` reports it: its size (also in bytes) and what Docker calls reclaimable. */
export type BuildCache = { size: string; sizeBytes: number; reclaimable: string };

/** The `Build Cache` row of `docker system df --format '{{.Type}}\t{{.Size}}\t{{.Reclaimable}}'`, or null. */
export function buildCacheFrom(dfOutput: string): BuildCache | null {
    for (const line of dfOutput.split("\n")) {
        const [type, size, reclaimable] = line.split("\t").map((field) => field.trim());
        if (type !== "Build Cache" || size === undefined) continue;
        const sizeBytes = parseSize(size);
        if (sizeBytes === null) return null;
        return { size, sizeBytes, reclaimable: (reclaimable ?? "").replace(/\s*\(.*\)$/, "") };
    }
    return null;
}

/**
 * Why Docker cannot be used (not installed, or its daemon is not reachable), or null when it can. A keeper run asks
 * once and hands the answer to each Docker step (docker-targets.ts hostKeeperDocker).
 */
export function dockerUnreachable(): string | null {
    const info = run(["docker", "info", "--format", "{{.ServerVersion}}"], { timeoutMs: 20_000 });
    if (info.code === 0) return null;
    return info.code === 127 ? "not installed" : "daemon not reachable";
}

/** Docker's build cache now, or why its size cannot be read. */
function readBuildCache(): BuildCache | string {
    const format = "{{.Type}}\t{{.Size}}\t{{.Reclaimable}}";
    const df = run(["docker", "system", "df", "--format", format], { timeoutMs: DOCKER_DF_TIMEOUT_MS });
    if (df.code !== 0) return `docker system df failed (exit ${df.code})`;
    return buildCacheFrom(df.stdout) ?? "docker system df reports no build cache size";
}

const cacheText = (cache: BuildCache): string => `build cache ${cache.size} (${cache.reclaimable} reclaimable)`;

/**
 * Run `docker <args>` (a prune) and say what it reclaimed; returns the bytes reclaimed, or null when the prune failed
 * or reported no size.
 */
function runPrune(args: readonly string[], say: (line: string) => void): number | null {
    const command = `docker ${args.join(" ")}`;
    const result = run(["docker", ...args], { timeoutMs: DOCKER_PRUNE_TIMEOUT_MS });
    if (result.code !== 0) {
        say(`${command} failed (exit ${result.code}): ${(result.stderr || result.stdout).trim().split("\n")[0]}`);
        return null;
    }
    const reclaimed = RECLAIMED.exec(result.stdout)?.[1]?.trim();
    say(`ran ${command}: reclaimed ${reclaimed ?? "nothing reported"}`);
    return parseSize(reclaimed);
}

/**
 * Step 1, first: Docker's build cache, whole, when Docker is reachable (`unreachable` null: dockerUnreachable), no
 * pull or build runs and the cache holds anything (see the top). Returns the GB reclaimed; a dry run prunes nothing
 * and returns the cache's size. Docker out of reach is said by step 3 (pruneDocker), so this says nothing then.
 */
export function pruneBuildCache(unreachable: string | null, dryRun: boolean, say: (line: string) => void): number {
    if (unreachable !== null) return 0;
    const busy = dockerBusy();
    if (busy !== null) {
        say(`docker build cache: skipped (${busy} is running; pruning now would delete what it builds with)`);
        return 0;
    }
    // A size Docker does not report never keeps the cache: pruning an empty one costs a second.
    const cache = readBuildCache();
    if (typeof cache !== "string" && cache.sizeBytes === 0) {
        say("docker build cache: empty, nothing to prune");
        return 0;
    }
    const command = `docker ${BUILDER_PRUNE.join(" ")}`;
    if (dryRun) {
        if (typeof cache === "string") {
            say(`would run ${command}: build cache size unknown (${cache})`);
            return 0;
        }
        say(`would run ${command}: ${cacheText(cache)}`);
        return cache.sizeBytes / GIB;
    }
    return (runPrune(BUILDER_PRUNE, say) ?? 0) / GIB;
}

/**
 * The low-disk alert's line for Docker's build cache (capacity.diskKeep false): what the keeper would prune, with its
 * size; nothing is pruned. Says nothing when Docker is out of reach or the cache is empty.
 */
export function noteBuildCache(say: (line: string) => void): void {
    if (dockerUnreachable() !== null) return;
    const cache = readBuildCache();
    if (typeof cache === "string") say(`docker build cache: cannot read its size (${cache})`);
    else if (cache.sizeBytes > 0) say(`would run docker ${BUILDER_PRUNE.join(" ")}: ${cacheText(cache)}`);
}

function readState(): DockerPruneState | null {
    try {
        const parsed = JSON.parse(readFileSync(paths.diskDockerPrune(), "utf8")) as Partial<DockerPruneState>;
        const reclaimed = parsed.reclaimedBytes;
        if (typeof parsed.atMs !== "number" || typeof parsed.freeGB !== "number") return null;
        return {
            atMs: parsed.atMs,
            freeGB: parsed.freeGB,
            reclaimedBytes: typeof reclaimed === "number" ? reclaimed : null,
        };
    } catch {
        return null;
    }
}

function writeState(state: DockerPruneState): void {
    try {
        mkdirSync(dirname(paths.diskDockerPrune()), { recursive: true });
        writeFileSync(paths.diskDockerPrune(), JSON.stringify(state));
    } catch {
        // A full disk: the next keeper run prunes once more, which is all this costs.
    }
}

export type DockerPruneContext = {
    dryRun: boolean;
    /** Free disk now, GB. */
    freeGB: number;
    /** The keeper's emergency level, GB: under it unused tagged images go too. */
    emergencyGB: number;
    /** Why Docker cannot be used, or null (dockerUnreachable, asked once per keeper run). */
    unreachable: string | null;
};

/** Step 3: images no container uses, when due (see the top); `say` gets one line. */
export function pruneDocker(context: DockerPruneContext, say: (line: string) => void): void {
    if (context.unreachable !== null) {
        say(`docker: skipped (${context.unreachable})`);
        return;
    }
    const skip = dockerPruneSkip({
        busy: dockerBusy(),
        last: readState(),
        nowMs: now().getTime(),
        freeGB: context.freeGB,
    });
    if (skip !== null) {
        say(`docker: skipped (${skip})`);
        return;
    }
    const prune = ["image", "prune", context.freeGB < context.emergencyGB ? "-af" : "-f"];
    if (context.dryRun) {
        say(`would run docker ${prune.join(" ")}`);
        return;
    }
    const startedMs = now().getTime();
    const reclaimedBytes = runPrune(prune, say);
    writeState({ atMs: startedMs, freeGB: context.freeGB, reclaimedBytes });
}
