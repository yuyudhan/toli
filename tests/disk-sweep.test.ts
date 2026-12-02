import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { wipeTargetBetweenBuilds } from "../src/fleet/cargo-lock.ts";
import type { KeepReport } from "../src/fleet/disk.ts";
import { sweepLine, sweepStaleArtifacts } from "../src/fleet/stale-sweep.ts";
import { atimeVerdict, sweepAge } from "../src/fleet/sweep-age.ts";
import type { ProcessUse, UseProbes } from "../src/fleet/target-use.ts";
import { age, agedTarget, artifact, buildOutput, dfLine, holdLock, keeperBox, setCapacity } from "./disk-fixture.ts";
import { sandbox, tempDir, withProject } from "./helpers.ts";

/**
 * A machine on which only `processes` run: a sweep test then never depends on what else runs on the host (a real
 * clippy-driver whose cwd cannot be read would otherwise keep the target).
 */
function machine(...processes: ProcessUse[]): UseProbes {
    return {
        processes: () => processes,
        openFiles: () => [],
        cargos: () => [],
        buildTools: () => [],
        builds: () => [],
        slots: () => [],
    };
}

// The keeper tests build a sandbox with git repos and several bin/toli runs: on a loaded machine that alone can take
// longer than bun's 5 s default.
setDefaultTimeout(60_000);

describe("sweeping stale artifacts out of a cargo target", () => {
    test("while a build holds the artifact lock it deletes nothing, however old: never a partial delete", () => {
        const target = join(realpathSync(tempDir("sweep")), "target");
        const { stale, fresh } = agedTarget(target, 240);
        const lock = artifact(join(target, "debug", ".cargo-artifact-lock"), 0);
        age(lock, 240);
        const release = holdLock(lock);
        try {
            expect(wipeTargetBetweenBuilds(target, 0)).toEqual({ wiped: false, reason: `a build holds ${lock}` });
            const swept = sweepStaleArtifacts(target, 180, false, machine());
            expect(swept.kept).toBe(`a build holds ${lock}`);
            expect(swept.artifacts).toBe(0);
            expect(sweepLine(target, swept, false)).toBe(`kept ${target}: in use (a build holds ${lock})`);
            for (const path of [...stale, ...fresh, lock]) expect(existsSync(path)).toBe(true);
        } finally {
            release();
        }
        const swept = sweepStaleArtifacts(target, 180, false, machine());
        expect(swept.kept).toBeUndefined();
        expect(swept.artifacts).toBe(4);
        expect(swept.bytes).toBeGreaterThanOrEqual(4 * 4096);
        expect(swept.failed).toEqual([]);
        for (const path of stale) expect(existsSync(path)).toBe(false);
        for (const path of [...fresh, lock]) expect(existsSync(path)).toBe(true);
    });

    test("the age setting decides what is stale; a dry run only counts", () => {
        const target = join(realpathSync(tempDir("sweep")), "target");
        const { lock, stale, fresh } = agedTarget(target, 120);
        expect(sweepStaleArtifacts(target, 180, false, machine()).artifacts).toBe(0);
        for (const path of stale) expect(existsSync(path)).toBe(true);
        const planned = sweepStaleArtifacts(target, 60, true, machine());
        expect(planned.artifacts).toBe(4);
        for (const path of stale) expect(existsSync(path)).toBe(true);
        expect(sweepStaleArtifacts(target, 60, false, machine()).artifacts).toBe(4);
        for (const path of stale) expect(existsSync(path)).toBe(false);
        for (const path of [...fresh, lock]) expect(existsSync(path)).toBe(true);
    });

    test("a folder holding a cargo lock is never swept, however old", () => {
        const target = join(realpathSync(tempDir("sweep")), "target");
        const nested = artifact(join(target, "debug", "build", "old-9f9f", ".cargo-lock"), 0);
        age(nested, 600);
        age(dirname(nested), 600);
        artifact(join(target, "debug", ".fingerprint", "x", "lib-x"));
        expect(sweepStaleArtifacts(target, 60, false, machine()).artifacts).toBe(0);
        expect(existsSync(nested)).toBe(true);
    });

    test("a build tool whose working folder cannot be seen keeps the target whole, however old", () => {
        const target = join(realpathSync(tempDir("sweep")), "target");
        const { stale, fresh, lock } = agedTarget(target, 240);
        const unseen: ProcessUse = { pid: "4242", args: "/usr/bin/clippy-driver --crate-name x", files: [], cwd: null };
        const swept = sweepStaleArtifacts(target, 180, false, machine(unseen));
        expect(swept.kept).toBe("clippy-driver (pid 4242) runs where it cannot be seen");
        expect(swept.artifacts).toBe(0);
        expect(sweepLine(target, swept, false)).toBe(
            `kept ${target}: in use (clippy-driver (pid 4242) runs where it cannot be seen)`,
        );
        for (const path of [...stale, ...fresh, lock]) expect(existsSync(path)).toBe(true);
    });

    test("atime tells use only where the mount keeps it current for that age", () => {
        expect(atimeVerdict("linux", ["rw", "noatime"], 180).atime).toBe(false);
        expect(atimeVerdict("linux", ["rw", "relatime"], 180).atime).toBe(false);
        expect(atimeVerdict("linux", ["rw", "relatime"], 24 * 60).atime).toBe(true);
        expect(atimeVerdict("linux", ["rw"], 180).atime).toBe(true);
        expect(atimeVerdict("darwin", ["apfs", "local", "journaled"], 180).atime).toBe(false);
        expect(atimeVerdict("darwin", ["apfs", "local", "strictatime"], 180).atime).toBe(true);
        expect(atimeVerdict("darwin", ["apfs", "noatime", "strictatime"], 180).atime).toBe(false);
    });

    test("a held target's trim never judges use by mtime: it waits for the age atime can tell, or takes none", () => {
        const at = (options: string[]) => (minutes: number) => atimeVerdict("linux", options, minutes);
        expect(sweepAge("stale", 180, at(["relatime"]))).toMatchObject({ atime: false, minutes: 180 });
        expect(sweepAge("trim", 180, at(["relatime"]))).toMatchObject({ atime: true, minutes: 24 * 60 });
        expect(sweepAge("trim", 180, at(["rw"]))).toMatchObject({ atime: true, minutes: 180 });
        expect(sweepAge("trim", 180, at(["noatime"]))).toEqual({
            atime: false,
            why: "atime cannot tell use (noatime mount)",
            minutes: null,
        });
    });

    test("under the emergency level disk keep never sweeps part of a target a build keeps locked, nor deletes it whole", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const clone = realpathSync(withProject(box, "alpha"));
        buildOutput(box, clone);
        const target = join(clone, "target");
        const { lock, stale } = agedTarget(target, 120);
        const machineFile = join(box.root, "config", "machine.json");
        const machine = JSON.parse(readFileSync(machineFile, "utf8")) as Record<string, unknown>;
        writeFileSync(machineFile, JSON.stringify({ ...machine, capacity: { diskSweepStaleMinutes: 60 } }));
        box.stub("docker", "exit 1");
        box.stub("sccache", "exit 2");
        // 1 GB free of 200 GB while the stale rlib is there, 100 GB after: floor 50, emergency level 6. A sweep of the
        // stale artifacts alone would end the run with the target's fresh artifacts left behind a live build.
        box.stub(
            "df",
            `if [ -e "${stale[0]}" ]; then kb=1048576; else kb=104857600; fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x 209715200 1 %s 50%% /\\n' "$kb"`,
        );
        const release = holdLock(lock);
        try {
            const keep = ["disk", "keep", "--floor", "50", "--json"];
            const report = JSON.parse(box.ok(keep, { env: { TOLI_DRY_RUN: "0" } })) as KeepReport;
            const lines = report.lines.join("\n");
            expect(lines).toContain(`kept ${target}: a build holds ${lock}`);
            expect(lines).not.toContain("stale artifacts");
            expect(report.lastResort).toBe(true);
            expect(lines).not.toContain("deleting it anyway");
            expect(existsSync(target)).toBe(true);
            expect(report.inUseLeft).toContainEqual({ path: target, reason: `a build holds ${lock}` });
        } finally {
            release();
        }
    });

    test("over the emergency level disk keep never touches a target a build keeps locked, however old", () => {
        const box = keeperBox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const clone = realpathSync(withProject(box, "alpha"));
        buildOutput(box, clone);
        const target = join(clone, "target");
        const { lock, stale, fresh } = agedTarget(target, 240);
        setCapacity(box, { diskSweepStaleMinutes: 60 });
        box.stub("docker", "exit 1");
        box.stub("sccache", "exit 2");
        // 20 GB free of 200 GB: under the floor (50), over the emergency level (6).
        box.stub("df", `kb=${20 * 1048576}\n${dfLine(200)}`);
        const release = holdLock(lock);
        try {
            const keep = ["disk", "keep", "--floor", "50", "--json"];
            const report = JSON.parse(box.ok(keep, { env: { TOLI_DRY_RUN: "0" } })) as KeepReport;
            const lines = report.lines.join("\n");
            expect(report.emergencyGB).toBe(6);
            expect(report.lastResort).toBe(false);
            expect(lines).toContain(`kept ${target}: a build holds ${lock}`);
            expect(lines).not.toContain("stale artifacts");
            for (const path of [...stale, ...fresh, lock]) expect(existsSync(path)).toBe(true);
        } finally {
            release();
        }
    });
});

describe("the disk keeper on a full disk", () => {
    test("with its lock and log unwritable it still frees, without the keeper lock and without crashing", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const idle = realpathSync(withProject(box, "alpha"));
        buildOutput(box, idle);
        box.stub("docker", "exit 1");
        box.stub("sccache", "exit 2");
        // A full disk for real: 1 GB free of 200 GB, under the emergency level, never this host's own free space.
        box.stub(
            "df",
            `printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x 209715200 1 1048576 99%% /\\n'`,
        );
        // Every write the keeper would make fails, for root too: logs/ is a file, the lock file a folder.
        const logs = join(box.root, "logs");
        rmSync(logs, { recursive: true, force: true });
        writeFileSync(logs, "not a folder\n");
        const keeperLock = join(box.root, "state", "disk-keep.lock");
        mkdirSync(keeperLock, { recursive: true });
        const result = box.toli(["disk", "keep", "--floor", "1000000000", "--json"], { env: { TOLI_DRY_RUN: "0" } });
        expect(result.stderr).not.toContain("    at ");
        expect(result.code).toBe(0);
        const report = JSON.parse(result.stdout) as KeepReport;
        expect(report.ran).toBe(true);
        const lines = report.lines.join("\n");
        expect(lines).toContain(`cannot write ${keeperLock} (`);
        expect(lines).toContain("freeing without the keeper lock");
        expect(lines).toContain(`deleted ${join(idle, "target")}, freed `);
        expect(existsSync(join(idle, "target"))).toBe(false);
        expect(result.stderr).toContain("lines not written to logs/disk.log");
        expect(readFileSync(logs, "utf8")).toBe("not a folder\n");
    });

    test("when the keeper cannot start, the fallback still sweeps stale artifacts out of an idle target, no crash", () => {
        const box = keeperBox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const clone = realpathSync(withProject(box, "alpha"));
        buildOutput(box, clone);
        const { lock, stale, fresh } = agedTarget(join(clone, "target"), 240);
        box.stub("df", "exit 1");
        const result = box.toli(["disk", "keep"], { env: { TOLI_DRY_RUN: "0" } });
        expect(result.stderr).not.toContain("    at ");
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("toli: disk keeper failed: cannot read free disk: df exited 1");
        expect(result.stdout).toContain(`swept 4 stale artifacts from ${join(clone, "target")}`);
        for (const path of stale) expect(existsSync(path)).toBe(false);
        for (const path of [...fresh, lock]) expect(existsSync(path)).toBe(true);
    });

    test("the fallback keeps a target in use whole: a build holding its lock", () => {
        const box = keeperBox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const clone = realpathSync(withProject(box, "alpha"));
        buildOutput(box, clone);
        const target = join(clone, "target");
        const { lock, stale, fresh } = agedTarget(target, 240);
        box.stub("df", "exit 1");
        const release = holdLock(lock);
        try {
            const result = box.toli(["disk", "keep"], { env: { TOLI_DRY_RUN: "0" } });
            expect(result.code).toBe(1);
            expect(result.stdout).toContain(`kept ${target}: in use (a build holds ${lock})`);
            expect(result.stdout).not.toContain("stale artifacts from");
            for (const path of [...stale, ...fresh, lock]) expect(existsSync(path)).toBe(true);
        } finally {
            release();
        }
    });
});
