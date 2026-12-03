// How the disk keeper's sweeps (src/fleet/stale-sweep.ts) read when an artifact was last used: from atime where the
// mount keeps it current enough for the age, otherwise from mtime for an idle target, and never from mtime for a held
// one (T4023): a build that finds an artifact up to date reads it without rewriting it.
import { readFileSync, realpathSync } from "node:fs";
import { platform, run } from "../core/util.ts";
import { within } from "./disk-scan.ts";
import { procFile } from "./resources.ts";

/**
 * What a sweep takes: `stale`, the entries nothing used for the stale age (an idle target); `trim`, a held checkout's
 * target between its builds (src/fleet/disk.ts): the entries atime shows unused (sweepAge) plus every entry of a
 * profile's `incremental` folder at any age.
 */
export type SweepScope = "stale" | "trim";

/** Linux relatime refreshes a file's atime at most once a day, so for younger ages atime cannot tell use. */
const RELATIME_MINUTES = 24 * 60;

/** Whether access times can tell use within the stale age on this mount, and why. */
export type AtimeVerdict = { atime: boolean; why: string };

/**
 * Whether atime can tell an artifact's last use within `staleMinutes` on a mount with `options`. `noatime`: never
 * updated. Linux `relatime` (the kernel default): updated at most once a day, so trusted only for a day or more. macOS
 * updates atime lazily unless the volume is mounted `strictatime`. Anything else (Linux `strictatime`): every read.
 */
export function atimeVerdict(os: string, options: readonly string[], staleMinutes: number): AtimeVerdict {
    if (options.includes("noatime")) return { atime: false, why: "by mtime: noatime mount" };
    if (os === "darwin") {
        return options.includes("strictatime")
            ? { atime: true, why: "by atime: strictatime mount" }
            : { atime: false, why: "by mtime: macOS updates atime lazily without strictatime" };
    }
    if (options.includes("relatime")) {
        return staleMinutes >= RELATIME_MINUTES
            ? { atime: true, why: "by atime: relatime mount, age of a day or more" }
            : { atime: false, why: "by mtime: relatime mount updates atime at most once a day" };
    }
    return { atime: true, why: "by atime: updated on every read" };
}

type Mount = { point: string; options: string[] };

/** Mounts from /proc/self/mounts (Linux; octal escapes such as `\040` decoded) or `mount` (macOS); null if unreadable. */
function mounts(): Mount[] | null {
    if (platform() === "darwin") {
        const listed = run(["mount"], { timeoutMs: 10_000 });
        if (listed.code !== 0) return null;
        const found: Mount[] = [];
        for (const line of listed.stdout.split("\n")) {
            const match = /^.+? on (.+) \(([^()]*)\)$/.exec(line);
            if (match?.[1] !== undefined && match[2] !== undefined)
                found.push({ point: match[1], options: match[2].split(/,\s*/) });
        }
        return found;
    }
    let text: string;
    try {
        text = readFileSync(procFile("self/mounts"), "utf8");
    } catch {
        return null;
    }
    const found: Mount[] = [];
    for (const line of text.split("\n")) {
        const [, point, , options] = line.split(" ");
        if (point === undefined || options === undefined) continue;
        const decoded = point.replace(/\\([0-7]{3})/g, (_, octal: string) =>
            String.fromCharCode(Number.parseInt(octal, 8)),
        );
        found.push({ point: decoded, options: options.split(",") });
    }
    return found;
}

/** The options of the mount holding `target`, or why they cannot be read. */
function optionsOf(target: string): { options: string[] } | { unreadable: string } {
    let real: string;
    try {
        real = realpathSync(target);
    } catch {
        return { unreadable: "target unreadable" };
    }
    let best: Mount | null = null;
    for (const mount of mounts() ?? []) {
        if (within(real, mount.point) && (best === null || mount.point.length > best.point.length)) best = mount;
    }
    return best === null ? { unreadable: "mount options unreadable" } : { options: best.options };
}

/** How use is read for artifacts under `target`: from the options of the mount holding it. */
export function timeSource(target: string, staleMinutes: number): AtimeVerdict {
    const found = optionsOf(target);
    if ("unreadable" in found) return { atime: false, why: `by mtime: ${found.unreadable}` };
    return atimeVerdict(platform(), found.options, staleMinutes);
}

/**
 * How far a file's atime may lag behind its last read on a mount with `options`, in minutes, and why; `minutes` null:
 * atime never tells a read (noatime, macOS without strictatime). Linux `relatime` refreshes it only when it is older
 * than the mtime or a day old, so a read within a day of the last recorded one may leave it unchanged.
 */
export function atimeLagOf(os: string, options: readonly string[]): { minutes: number | null; why: string } {
    if (options.includes("noatime")) return { minutes: null, why: "atime cannot tell use (noatime mount)" };
    if (os === "darwin")
        return options.includes("strictatime")
            ? { minutes: 0, why: "by atime: strictatime mount" }
            : { minutes: null, why: "atime cannot tell use (macOS updates atime lazily without strictatime)" };
    if (options.includes("relatime")) return { minutes: RELATIME_MINUTES, why: "by atime: relatime mount" };
    return { minutes: 0, why: "by atime: updated on every read" };
}

/** atimeLagOf for the mount holding `target`; null minutes when its options cannot be read. */
export function atimeLag(target: string): { minutes: number | null; why: string } {
    const found = optionsOf(target);
    if ("unreadable" in found) return { minutes: null, why: `atime cannot tell use (${found.unreadable})` };
    return atimeLagOf(platform(), found.options);
}

/**
 * How a sweep of `scope` reads use, and the age in minutes past which an entry outside `incremental` is stale; `null`:
 * none is. A `stale` sweep (an idle target) falls back to mtime where atime cannot tell use. A `trim` (a held target,
 * see the file header) never does: it raises the age to the one atime can tell (relatime's day), or takes nothing outside
 * `incremental` where atime never tells use. `verdictAt` reads the mount's verdict for an age (timeSource).
 */
export function sweepAge(
    scope: SweepScope,
    staleMinutes: number,
    verdictAt: (minutes: number) => AtimeVerdict,
): AtimeVerdict & { minutes: number | null } {
    const verdict = verdictAt(staleMinutes);
    if (scope === "stale" || verdict.atime) return { ...verdict, minutes: staleMinutes };
    const daily = Math.max(staleMinutes, RELATIME_MINUTES);
    const later = verdictAt(daily);
    if (later.atime) return { ...later, minutes: daily };
    return { atime: false, why: `atime cannot tell use (${verdict.why.replace(/^by mtime: /, "")})`, minutes: null };
}

/** The time before which nothing in an entry may have been used for a sweep at `minutes` to take it (sweepAge). */
export function cutoffOf(minutes: number | null): number {
    return minutes === null ? Number.NEGATIVE_INFINITY : Date.now() - minutes * 60_000;
}
