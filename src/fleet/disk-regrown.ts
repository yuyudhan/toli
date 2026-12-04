// The disk keeper's record of the build folders it deleted lately (state/disk-keep.deleted.json), and the rule that
// leaves a small one alone once it grows back, while free disk is over the emergency level (src/fleet/disk.ts).
import { readFileSync } from "node:fs";
import { paths } from "../core/paths.ts";
import { now, writeJsonAtomic } from "../core/util.ts";
import { measuredGB } from "./disk-scan.ts";
import { describe, gb } from "./disk-state.ts";

/**
 * How long a build folder the keeper deleted (steps 1 and 2) is left alone once it grows back, while free disk is over
 * the emergency level and the folder is measured under REDELETE_REGROWN_GB: a folder a build refills within a minute
 * frees next to nothing, and deleting it again every minute only costs that build its cache (T2122: one 0.6 GB target
 * deleted 71 times a day, free disk just under the floor all along).
 */
export const REDELETE_AFTER_MS = 6 * 60 * 60_000;

/**
 * A regrown folder of at least this size goes again like any idle one: deleting it frees a real share of a floor gap.
 * Over 3x the 0.6 GB target T2122 deleted 71 times a day; under a third of the smallest idle cargo targets (6.6 GB to
 * 21 GB) the 6 h rule left alone on machines under the floor. So does one whose size `du` cannot read in full: its
 * partial total says nothing of how much it would free (T1429: a 49.5 GB target refilled to 64 GB in 4 h while free
 * disk fell from under the floor to 0.1 GB).
 */
export const REDELETE_REGROWN_GB = 2;

/** A time as the keeper's lines print it: `2026-12-03 14:05 UTC`. */
const clock = (ms: number): string => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * One keeper run's view of state/disk-keep.deleted.json (path -> ms): the build folders of steps 1 and 2 it deleted
 * within REDELETE_AFTER_MS. A missing, unreadable or unwritable file holds nothing back: disk never stops the keeper.
 */
export class RecentDeletions {
    private readonly recent = RecentDeletions.read();
    private readonly deleted: string[] = [];
    private readonly waiting: (() => void)[] = [];
    private readonly left: { path: string; sizeGB: number; untilMs: number }[] = [];

    private static read(): Map<string, number> {
        let saved: unknown;
        try {
            saved = JSON.parse(readFileSync(paths.diskKeepDeleted(), "utf8"));
        } catch {
            return new Map(); // None recorded yet, or a file a full disk cut short: no folder is held back.
        }
        if (typeof saved !== "object" || saved === null || Array.isArray(saved)) return new Map();
        const since = now().getTime() - REDELETE_AFTER_MS;
        const recent = new Map<string, number>();
        for (const [path, ms] of Object.entries(saved)) if (typeof ms === "number" && ms > since) recent.set(path, ms);
        return recent;
    }

    /**
     * Why `path`, deleted lately and back since, stays for now; null when it may go. Free disk, then the folder's size
     * (`du`), is read only for a folder deleted lately; only one measured small stays. A folder left alone gets `later`
     * (its deletion under the emergency rule) through `underEmergency`.
     */
    regrown(path: string, freeGB: () => number, emergencyGB: number, later: () => void): string | null {
        const at = this.recent.get(path);
        if (at === undefined || freeGB() < emergencyGB) return null;
        const size = measuredGB(path);
        if (size === null || size >= REDELETE_REGROWN_GB) return null;
        this.waiting.push(later);
        const untilMs = at + REDELETE_AFTER_MS;
        this.left.push({ path, sizeGB: size, untilMs });
        const minutes = Math.floor((now().getTime() - at) / 60_000);
        return `the keeper deleted it ${minutes} min ago and it grew back to ${gb(size)}, under ${gb(REDELETE_REGROWN_GB)}; left alone for ${REDELETE_AFTER_MS / 3_600_000} h (until ${clock(untilMs)}) while free disk is over the emergency level ${gb(emergencyGB)}`;
    }

    /** The done line's text for the folders `regrown` left alone that `gone` does not hold; empty when there are none. */
    leftAlone(gone: ReadonlySet<string>): string {
        const left = this.left.filter((folder) => !gone.has(folder.path));
        if (left.length === 0) return "";
        const named = left.map((folder) => `${folder.path} (${gb(folder.sizeGB)}, until ${clock(folder.untilMs)})`);
        return `; left alone as regrown: ${named.join(", ")}`;
    }

    /**
     * Free disk fell under the emergency level after a folder was left alone: delete each such folder like any idle
     * one, until free disk is over that level again. A folder left alone never counts as one in use (disk-hold.ts).
     */
    underEmergency(over: () => boolean): void {
        for (const later of this.waiting.splice(0)) if (!over()) later();
    }

    /** Pass a deletion's refusal through, noting `path` as deleted when there is none and it was no dry run. */
    note(path: string, dryRun: boolean, refusal: string | null): string | null {
        if (refusal === null && !dryRun) this.deleted.push(path);
        return refusal;
    }

    /** Write this run's deletions, dropping expired ones: null when written or none, else the line for the log. */
    save(): string | null {
        if (this.deleted.length === 0) return null;
        const at = now().getTime();
        for (const path of this.deleted) this.recent.set(path, at);
        try {
            writeJsonAtomic(paths.diskKeepDeleted(), Object.fromEntries(this.recent));
            return null;
        } catch (error) {
            return `cannot write ${paths.diskKeepDeleted()} (${describe(error)}): a folder that grows back may go again`;
        }
    }
}
