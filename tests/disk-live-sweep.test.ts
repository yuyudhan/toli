// T1041: a release gate built for days in one checkout while its target grew to 315 GB of superseded artifacts; the
// keeper kept the target whole because the build held it, and freed nothing. Now, while a live build holds a target,
// the keeper sweeps what that build cannot be using: whole cargo units nothing read or wrote since before the oldest
// live build using the target started, and for the minimum age; never one the build read since it started.
import { describe, expect, test } from "bun:test";
import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { KeepReport } from "../src/fleet/disk.ts";
import type { LiveBuild } from "../src/fleet/live-builds.ts";
import { QUARANTINE, sweepUnderLiveBuild } from "../src/fleet/live-sweep.ts";
import type { UseProbes } from "../src/fleet/target-use.ts";
import { artifact, buildOutput, dfLine, holdLock, keeperBox, keeperTest, linuxMount } from "./disk-fixture.ts";
import { tempDir, withProject } from "./helpers.ts";

const HOUR_MS = 3_600_000;

/** Set `path`'s atime to `readHours` ago and its mtime to `writtenHours` ago. */
function used(path: string, readHours: number, writtenHours: number): void {
    const ago = (hours: number): Date => new Date(Date.now() - hours * HOUR_MS);
    utimesSync(path, ago(readHours), ago(writtenHours));
}

/**
 * A cargo unit in the profile dir `debug`: its rlib in deps and its fingerprint folder, every file last read
 * `readHours` ago and written `writtenHours` ago. Returns the entries a sweep would take, rlib first.
 */
function unit(debug: string, name: string, hash: string, readHours: number, writtenHours = readHours): string[] {
    const rlib = artifact(join(debug, "deps", `lib${name}-${hash}.rlib`));
    const fingerprint = artifact(join(debug, ".fingerprint", `${name}-${hash}`, `lib-${name}`));
    used(rlib, readHours, writtenHours);
    used(fingerprint, readHours, writtenHours);
    used(dirname(fingerprint), writtenHours, writtenHours);
    return [rlib, dirname(fingerprint)];
}

/** An incremental session of `crate` in the profile dir `debug`, last used `hours` ago. */
function session(debug: string, crate: string, hours: number): string {
    const file = artifact(join(debug, "incremental", crate, "s-abc-working", "dep-graph.bin"));
    used(file, hours, hours);
    used(dirname(file), hours, hours);
    used(dirname(dirname(file)), hours, hours);
    return dirname(dirname(file));
}

describe("a target a live build holds", () => {
    keeperTest("loses what its build cannot be using, never a unit the build read since it started", () => {
        const box = keeperBox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const clone = realpathSync(withProject(box, "alpha"));
        buildOutput(box, clone);
        const target = join(clone, "target");
        const debug = join(target, "debug");
        // The build started 30 h ago. Superseded: a unit and an incremental session nobody used for 3 days.
        const gone = [...unit(debug, "old", "0123456789abcdef", 72), session(debug, "old_crate-1x2y3z4w5v6u7", 72)];
        // Built 3 days ago, but the live build read its fingerprint 26 h ago: it links that rlib, so the unit stays.
        const read = unit(debug, "serde", "fedcba9876543210", 72);
        used(join(debug, ".fingerprint", "serde-fedcba9876543210", "lib-serde"), 26, 72);
        // What the live build wrote itself.
        const fresh = [...unit(debug, "new", "aabbccddeeff0011", 1), session(debug, "alpha-2a3b4c5d6e7f8", 1)];
        // A Linux machine (atime on every read) whose one process is that build: a cargo in the clone since 30 h ago.
        const env = linuxMount("rw");
        const proc = env.TOLI_PROC_DIR ?? "";
        const bootSeconds = Math.floor((Date.now() - 40 * HOUR_MS) / 1000);
        writeFileSync(join(proc, "stat"), `cpu  1 2 3 4\nbtime ${bootSeconds}\nprocesses 9\n`);
        const pid = join(proc, "4301");
        mkdirSync(pid);
        writeFileSync(join(pid, "comm"), "cargo\n");
        writeFileSync(join(pid, "environ"), "HOME=/home/x\0");
        writeFileSync(join(pid, "cmdline"), "cargo\0test\0");
        writeFileSync(join(pid, "maps"), "");
        // Field 22, the start in ticks since boot (100 a second): 10 h after a boot 40 h ago.
        writeFileSync(
            join(pid, "stat"),
            `4301 (cargo) S 1 4301 4301 0 -1 4194560 0 0 0 0 0 0 0 0 20 0 1 0 3600000 0 0\n`,
        );
        symlinkSync(clone, join(pid, "cwd"));
        box.stub("docker", "exit 1");
        box.stub("sccache", "exit 2");
        // 30 GB free of 200 GB (floor 50, emergency level 6) until the superseded rlib is gone, 100 GB after.
        box.stub(
            "df",
            `if [ -e "${gone[0]}" ]; then kb=$((30 * 1048576)); else kb=$((100 * 1048576)); fi\n${dfLine(200)}`,
        );
        const release = holdLock(join(debug, ".cargo-lock"));
        let report: KeepReport;
        try {
            const keep = ["disk", "keep", "--floor", "50", "--json"];
            report = JSON.parse(box.ok(keep, { env: { TOLI_DRY_RUN: "0", ...env } })) as KeepReport;
        } finally {
            release();
        }
        const swept = report.lines.find((line) =>
            line.startsWith(`swept 3 stale artifacts from ${target} under a live build (unused since `),
        );
        expect(swept).toContain("before cargo (pid 4301) started at ");
        expect(swept).toEndWith("(step 1: stale artifacts of a target a live build holds)");
        expect(swept).toMatch(/, freed [\d.]+ GB \(\d+ bytes\) \(step 1/);
        expect(report.lines.join("\n")).not.toContain(`deleted ${target}`);
        for (const path of gone) expect(existsSync(path)).toBe(false);
        for (const path of [...read, ...fresh, join(debug, "deps", "libx.rlib"), join(debug, ".cargo-lock")])
            expect(existsSync(path)).toBe(true);
        expect(report.freeAfterGB).toBe(100);
    });
});

describe("sweeping under a live build", () => {
    const setUp = (): { target: string; debug: string; probes: UseProbes; why: string } => {
        const workspace = realpathSync(tempDir("live"));
        const target = join(workspace, "target");
        const build: LiveBuild = { label: "cargo (pid 7)", pid: 7, cwd: workspace, targetDir: null, args: [] };
        const probes: UseProbes = {
            processes: () => [],
            openFiles: () => [],
            cargos: () => [],
            buildTools: () => [],
            builds: () => [build],
            slots: () => [],
        };
        return { target, debug: join(target, "debug"), probes, why: `cargo (pid 7) builds in ${workspace}` };
    };

    test("on a relatime mount it takes only what was unused for a day before the build started", () => {
        const { target, debug, probes } = setUp();
        const gone = unit(debug, "old", "0123456789abcdef", 72);
        // Unused since before the build started 30 h ago, but within relatime's day of it: the build may have read
        // it without moving its atime.
        const kept = unit(debug, "near", "1123456789abcdef", 40);
        const swept = sweepUnderLiveBuild(target, 60, false, {
            use: probes,
            startedAt: () => Date.now() - 30 * HOUR_MS,
            lag: () => ({ minutes: 24 * 60, why: "by atime: relatime mount" }),
        });
        expect(swept?.kept).toBeUndefined();
        expect(swept?.artifacts).toBe(2);
        for (const path of gone) expect(existsSync(path)).toBe(false);
        for (const path of kept) expect(existsSync(path)).toBe(true);
    });

    test("takes nothing when a live build's start, or what atime tells, is unknown; no live build leaves it alone", () => {
        const { target, debug, probes, why } = setUp();
        const old = unit(debug, "old", "0123456789abcdef", 72);
        const unknownStart = sweepUnderLiveBuild(target, 60, false, {
            use: probes,
            startedAt: () => null,
            lag: () => ({ minutes: 0, why: "by atime: updated on every read" }),
        });
        expect(unknownStart?.kept).toBe(`${why}; cannot tell when cargo (pid 7) started`);
        const noatime = sweepUnderLiveBuild(target, 60, false, {
            use: probes,
            startedAt: () => Date.now() - 30 * HOUR_MS,
            lag: () => ({ minutes: null, why: "atime cannot tell use (noatime mount)" }),
        });
        expect(noatime?.kept).toBe(`${why}; atime cannot tell use (noatime mount), so a live build's artifacts stay`);
        expect(sweepUnderLiveBuild(target, 60, false, { use: { ...probes, builds: () => [] } })).toBeNull();
        for (const path of old) expect(existsSync(path)).toBe(true);
    });

    /** Entries left under a quarantine name anywhere in the profile dir `debug`'s artifact folders. */
    const quarantined = (debug: string): string[] =>
        ["deps", "build", ".fingerprint", "incremental"].flatMap((dir) =>
            existsSync(join(debug, dir))
                ? readdirSync(join(debug, dir)).filter((name) => name.startsWith(QUARANTINE))
                : [],
        );
    const strict = { startedAt: () => Date.now() - 30 * HOUR_MS, lag: () => ({ minutes: 0, why: "by atime" }) };

    test("a unit a cargo reads between the listing and the deletion stays whole", () => {
        const { target, debug, probes } = setUp();
        // A cargo's fingerprint pass finds this unit fresh, and a rustc reads that rlib, after the sweep listed both.
        const checked = unit(debug, "checked", "2123456789abcdef", 72);
        const linked = unit(debug, "linked", "3123456789abcdef", 72);
        const gone = unit(debug, "old", "0123456789abcdef", 72);
        const swept = sweepUnderLiveBuild(target, 60, false, {
            ...strict,
            use: {
                ...probes,
                openFiles: () => {
                    used(join(debug, ".fingerprint", "checked-2123456789abcdef", "lib-checked"), 0, 72);
                    used(linked[0] ?? "", 0, 72);
                    return [];
                },
            },
        });
        expect(swept?.artifacts).toBe(2);
        expect(swept?.failed).toEqual([]);
        for (const path of gone) expect(existsSync(path)).toBe(false);
        for (const path of [...checked, ...linked]) expect(existsSync(path)).toBe(true);
        expect(existsSync(join(debug, ".fingerprint", "checked-2123456789abcdef", "lib-checked"))).toBe(true);
        expect(quarantined(debug)).toEqual([]);
    });

    test("an untouched stale unit goes with every output; one cargo rebuilds meanwhile keeps what it wrote", () => {
        const { target, debug, probes } = setUp();
        const hash = "0123456789abcdef";
        const outputs = [
            artifact(join(debug, "deps", `libold-${hash}.rmeta`)),
            artifact(join(debug, "deps", `old-${hash}.d`)),
            artifact(join(debug, "build", `old-${hash}`, "out", "generated.rs")),
        ];
        for (const path of outputs) used(path, 72, 72);
        used(dirname(outputs[2] ?? ""), 72, 72);
        used(join(debug, "build", `old-${hash}`), 72, 72);
        const gone = [...unit(debug, "old", hash, 72), ...outputs.slice(0, 2), join(debug, "build", `old-${hash}`)];
        // Its fingerprint gone stale, a cargo rebuilds this unit while the sweep runs: a new rlib under the old name.
        const rebuilt = unit(debug, "rebuilt", "4123456789abcdef", 72);
        const swept = sweepUnderLiveBuild(target, 60, false, {
            ...strict,
            use: {
                ...probes,
                openFiles: () => {
                    writeFileSync(rebuilt[0] ?? "", "rebuilt");
                    return [];
                },
            },
        });
        expect(swept?.artifacts).toBe(5);
        expect(swept?.bytes).toBeGreaterThan(0);
        expect(swept?.failed).toEqual([]);
        for (const path of gone) expect(existsSync(path)).toBe(false);
        expect(readFileSync(rebuilt[0] ?? "", "utf8")).toBe("rebuilt");
        expect(existsSync(rebuilt[1] ?? "")).toBe(true);
        expect(quarantined(debug)).toEqual([]);
    });

    test("what a crashed sweep left quarantined goes, never an output a build uses or a unit cargo rebuilt", () => {
        const { target, debug, probes } = setUp();
        // Crashed after hiding a fingerprint a cargo had read an hour before: its rlib is in use.
        const readHidden = artifact(join(debug, ".fingerprint", `${QUARANTINE}dep-5123456789abcdef`, "lib-dep"));
        used(readHidden, 1, 72);
        const readRlib = artifact(join(debug, "deps", "libdep-5123456789abcdef.rlib"));
        used(readRlib, 1, 72);
        // Crashed while deleting a stale unit: its rlib and fingerprint quarantined, its rmeta not yet.
        const halfGone = [
            artifact(join(debug, ".fingerprint", `${QUARANTINE}half-6123456789abcdef`, "lib-half")),
            artifact(join(debug, "deps", `${QUARANTINE}libhalf-6123456789abcdef.rlib`)),
            artifact(join(debug, "deps", "libhalf-6123456789abcdef.rmeta")),
        ];
        for (const path of halfGone) used(path, 72, 72);
        // Crashed after hiding a fingerprint; cargo has since rebuilt the unit under its own names.
        const staleHidden = artifact(join(debug, ".fingerprint", `${QUARANTINE}re-7123456789abcdef`, "lib-re"));
        used(staleHidden, 72, 72);
        const rebuilt = unit(debug, "re", "7123456789abcdef", 1);
        const swept = sweepUnderLiveBuild(target, 60, false, { ...strict, use: probes });
        expect(swept?.failed).toEqual([]);
        expect(quarantined(debug)).toEqual([]);
        for (const path of halfGone) expect(existsSync(path)).toBe(false);
        for (const path of [readRlib, ...rebuilt]) expect(existsSync(path)).toBe(true);
    });
});
