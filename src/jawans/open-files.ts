// Whether another process has a file open, for `bin/toli scrub --apply` (src/jawans/scrub.ts): scrub replaces a file by
// renaming a new one over it, so a process still holding the old file open would go on writing to an inode that no
// longer has a name, and everything it wrote after the scrub would be lost. Linux reads /proc/<pid>/fd, anywhere else
// asks `lsof`. A probe that cannot tell throws (the caller then skips, never rewrites): `lsof` missing or timing out,
// or /proc unreadable. A /proc entry of another user's process is not readable and counts as not holding the file.
import { readdirSync, readlinkSync, realpathSync } from "node:fs";

/** True when some process holds `path` open; throws when that cannot be told. */
export type OpenProbe = (path: string) => boolean;

const LSOF_TIMEOUT_MS = 10_000;

const code = (error: unknown): string =>
    error instanceof Error && typeof Reflect.get(error, "code") === "string"
        ? String(Reflect.get(error, "code"))
        : "error";

function openViaProc(target: string): boolean {
    for (const pid of readdirSync("/proc").filter((entry) => /^\d+$/.test(entry))) {
        let fds: string[];
        try {
            fds = readdirSync(`/proc/${pid}/fd`);
        } catch (error) {
            // Gone since the listing, or another user's: not ours to see.
            if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(code(error))) continue;
            throw error;
        }
        for (const fd of fds) {
            try {
                if (readlinkSync(`/proc/${pid}/fd/${fd}`) === target) return true;
            } catch {
                // The descriptor closed between the listing and the read.
            }
        }
    }
    return false;
}

function openViaLsof(target: string): boolean {
    try {
        const result = Bun.spawnSync(["lsof", "-w", "-nP", "-F", "n", "--", target], {
            env: process.env,
            stdout: "pipe",
            stderr: "pipe",
            timeout: LSOF_TIMEOUT_MS,
        });
        // 0: some process holds it. 1: none does, unless lsof also complained (an unreadable path, a failed scan).
        if (result.exitCode === 0) return true;
        if (result.exitCode === 1 && result.stderr.length === 0) return false;
        throw new Error(`lsof failed (exit ${result.exitCode ?? "killed"})`);
    } catch (error) {
        if (error instanceof Error && error.message.startsWith("lsof failed")) throw error;
        throw new Error(`lsof could not run (${code(error)})`);
    }
}

/** The probe for this machine. */
export const openProbe: OpenProbe = (path) => {
    const target = realpathSync(path);
    return process.platform === "linux" ? openViaProc(target) : openViaLsof(target);
};
