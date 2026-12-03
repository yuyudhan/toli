// Measuring this machine (src/fleet/resources.ts localResources, the disk keeper, health): memory, load and disk
// from the platform's own tools, and Linux's /proc files. `TOLI_PROC_DIR` points procFile elsewhere in tests.
import { existsSync, readFileSync } from "node:fs";
import { loadavg, totalmem } from "node:os";
import { join } from "node:path";
import { platform, run } from "../core/util.ts";

/** macOS: (free + inactive + speculative + purgeable) pages × page size, in MB; null when unparseable. */
export function parseVmStat(text: string): number | null {
    const pageSize = /page size of (\d+) bytes/.exec(text);
    if (!pageSize) return null;
    let pages = 0;
    for (const label of ["free", "inactive", "speculative", "purgeable"]) {
        const match = new RegExp(`^Pages ${label}:\\s+(\\d+)\\.?\\s*$`, "m").exec(text);
        if (!match) return null;
        pages += Number(match[1]);
    }
    return Math.floor((pages * Number(pageSize[1])) / (1024 * 1024));
}

/** Linux: MemTotal and MemAvailable from /proc/meminfo, in MB; null when either is missing. */
export function parseMeminfo(text: string): { totalMB: number; availableMB: number } | null {
    const field = (name: string): number | null => {
        const match = new RegExp(`^${name}:\\s+(\\d+)\\s*kB\\s*$`, "m").exec(text);
        return match ? Math.floor(Number(match[1]) / 1024) : null;
    };
    const totalMB = field("MemTotal");
    const availableMB = field("MemAvailable");
    return totalMB === null || availableMB === null ? null : { totalMB, availableMB };
}

/** Linux: the 1- and 5-minute load averages, the first two fields of /proc/loadavg; null when unparseable. */
export function parseLoadavg(text: string): { load1: number; load5: number } | null {
    const match = /^(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s/.exec(text);
    return match ? { load1: Number(match[1]), load5: Number(match[2]) } : null;
}

/** Free space (GB, one decimal) on the filesystem holding `dir`, from POSIX `df -Pk`; null when unreadable. */
export function parseDf(text: string): number | null {
    return parseDfVolume(text)?.freeGB ?? null;
}

/** Free and total size (GB, one decimal, rounded down) of the filesystem in `df -Pk` output; null when unreadable. */
export function parseDfVolume(text: string): { freeGB: number; totalGB: number } | null {
    const lines = text.trim().split("\n");
    const columns = (lines.at(-1) ?? "").trim().split(/\s+/);
    if (lines.length < 2 || columns.length < 4) return null;
    const totalKB = Number(columns[1]);
    const availableKB = Number(columns[3]);
    if (!Number.isFinite(totalKB) || !Number.isFinite(availableKB)) return null;
    const toGB = (kb: number): number => Math.floor((kb / (1024 * 1024)) * 10) / 10;
    return { freeGB: toGB(availableKB), totalGB: toGB(totalKB) };
}

/** Linux's /proc; `TOLI_PROC_DIR` overrides it for tests. */
export function procFile(name: string): string {
    return join(process.env.TOLI_PROC_DIR ?? "/proc", name);
}

export function measureMemory(): { totalMB: number; availableMB: number } | string {
    if (platform() === "darwin") {
        const result = run(["vm_stat"], { timeoutMs: 10_000 });
        if (result.code !== 0) return `vm_stat exited ${result.code}`;
        const availableMB = parseVmStat(result.stdout);
        if (availableMB === null) return "vm_stat output not understood";
        return { totalMB: Math.floor(totalmem() / (1024 * 1024)), availableMB };
    }
    const meminfo = procFile("meminfo");
    if (!existsSync(meminfo)) return `${meminfo} missing`;
    return parseMeminfo(readFileSync(meminfo, "utf8")) ?? `${meminfo} not understood`;
}

/** macOS: os.loadavg(). Linux: /proc/loadavg, falling back to os.loadavg() (the same kernel numbers) when unreadable. */
export function measureLoad(): { load1: number; load5: number } {
    const [load1 = 0, load5 = 0] = loadavg();
    if (platform() === "darwin") return { load1, load5 };
    const file = procFile("loadavg");
    return (existsSync(file) ? parseLoadavg(readFileSync(file, "utf8")) : null) ?? { load1, load5 };
}

/** Free GB on the filesystem holding `dir`, or why it could not be read. */
export function measureDisk(dir: string): number | string {
    const volume = measureVolume(dir);
    return typeof volume === "string" ? volume : volume.freeGB;
}

/** Free and total GB of the filesystem holding `dir`, or why they could not be read. */
export function measureVolume(dir: string): { freeGB: number; totalGB: number } | string {
    const result = run(["df", "-Pk", dir], { timeoutMs: 10_000 });
    if (result.code !== 0) return `df exited ${result.code}`;
    return parseDfVolume(result.stdout) ?? "df output not understood";
}
