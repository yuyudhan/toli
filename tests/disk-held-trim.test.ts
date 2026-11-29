// T3133: a rail jawan's checkout held its 200 GB target, so the keeper skipped it and freed nothing while free disk
// ran to 0. Between its builds, a held checkout's target is now trimmed: its stale artifacts and every incremental
// entry go, never the whole target, and nothing goes while a build is live in it.
// T4023: a release train's gate died of ENOSPC; between that run and the next nothing ran in its clone, and the trim
// under the emergency level judged use by mtime (relatime mount), so it took 304 GB of warm artifacts the gate reused
// without rewriting, and the next run built cold. A held target's trim now judges use by atime alone.
import { describe, expect } from "bun:test";
import { existsSync, realpathSync, utimesSync } from "node:fs";
import { join } from "node:path";
import type { KeepReport } from "../src/fleet/disk.ts";
import {
    agedTarget,
    artifact,
    buildOutput,
    dfLine,
    holdLock,
    keeperBox,
    keeperTest,
    linuxMount,
    releaseTrain,
    runningJawan,
} from "./disk-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

const JAWAN = "jawan j-20261105-000000-test works in it";
const TRIM_STEP = "step 1: trim of a held checkout's target between its builds";

/**
 * Machine m1 with project alpha, whose clone a running jawan works in; its target holds artifacts unused for 10 h,
 * fresh ones and a fresh incremental session. On a 200 GB disk (emergency level 6 GB), 30 GB are free while that
 * session is there and 100 GB once it is gone, so the keeper (floor 50) must take it to get back to the floor.
 */
function heldClone(box: Sandbox): { target: string; stale: string[]; fresh: string[]; session: string } {
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = realpathSync(withProject(box, "alpha"));
    buildOutput(box, clone);
    const target = join(clone, "target");
    const { stale, fresh } = agedTarget(target, 600);
    const session = join(target, "debug", "incremental", "alpha-9z8y", "s-new-working");
    artifact(join(session, "dep-graph.bin"));
    runningJawan(box, "alpha", clone);
    box.stub("docker", "exit 1");
    box.stub("sccache", "exit 2");
    box.stub("df", `if [ -e "${session}" ]; then kb=$((30 * 1048576)); else kb=$((100 * 1048576)); fi\n${dfLine(200)}`);
    return { target, stale, fresh, session };
}

/** A keeper run on a Linux machine whose mount keeps atime current (strictatime): atime tells a held target's use. */
const keep = (box: Sandbox, env = linuxMount("rw")): KeepReport =>
    JSON.parse(
        box.ok(["disk", "keep", "--floor", "50", "--json"], { env: { TOLI_DRY_RUN: "0", ...env } }),
    ) as KeepReport;

describe("a held checkout's target between its builds", () => {
    keeperTest("loses its stale artifacts and incremental output, never the whole target", () => {
        const box = keeperBox();
        const { target, stale, fresh, session } = heldClone(box);
        const report = keep(box);
        const lines = report.lines.join("\n");
        expect(lines).toContain(`skipped ${target}: ${JAWAN}`);
        const swept = `swept 5 stale or incremental artifacts from ${target} (unused for 180 min, or incremental, `;
        const trim = report.lines.find((line) => line.startsWith(swept));
        expect(trim).toEndWith(`(${TRIM_STEP})`);
        expect(lines).not.toContain(`deleted ${target}`);
        for (const path of stale) expect(existsSync(path)).toBe(false);
        expect(existsSync(session)).toBe(false);
        for (const path of fresh) expect(existsSync(path)).toBe(true);
        expect(existsSync(join(target, "debug", "deps", "libx.rlib"))).toBe(true);
        expect(existsSync(join(target, "debug", ".cargo-lock"))).toBe(true);
        expect(report.freeAfterGB).toBe(100);
    });

    keeperTest("stays whole while a build holds cargo's lock in it, and the keeper says why", () => {
        const box = keeperBox();
        const { target, stale, session } = heldClone(box);
        const lock = join(target, "debug", ".cargo-lock");
        const release = holdLock(lock);
        try {
            const lines = keep(box).lines.join("\n");
            expect(lines).toContain(`kept ${target}: in use (a build holds ${lock}) (${TRIM_STEP})`);
            for (const path of stale) expect(existsSync(path)).toBe(true);
            expect(existsSync(session)).toBe(true);
        } finally {
            release();
        }
    });
});

/** Set `path`'s atime to `readMinutes` ago and its mtime to `writtenMinutes` ago. */
function used(path: string, readMinutes: number, writtenMinutes: number): void {
    const ago = (minutes: number): Date => new Date(Date.now() - minutes * 60_000);
    utimesSync(path, ago(readMinutes), ago(writtenMinutes));
}

/**
 * Machine m1 with alpha, the clone of a release train (T1's live jawan) between two gate runs: no cargo, rustc, slot
 * or gate runs. Its target holds a warm cache built 10 h ago and read by the last run 5 min ago, a superseded artifact
 * nobody read for 2 days, and an incremental session. Beside it, beta: an idle clone whose target holds artifacts of
 * the same ages. On a 200 GB disk (emergency level 6 GB), 1 GB is free until both alpha's `fullWhile` entry and
 * beta's target are gone, 100 GB after.
 */
function trainBetweenRuns(
    box: Sandbox,
    fullWhile: "superseded" | "session",
): {
    alpha: string;
    warm: string[];
    superseded: string;
    session: string;
    beta: string;
} {
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const alpha = realpathSync(withProject(box, "alpha"));
    const beta = realpathSync(withProject(box, "beta"));
    const clone = (root: string): { warm: string[]; superseded: string; session: string } => {
        buildOutput(box, root);
        const debug = join(root, "target", "debug");
        const warm = [
            artifact(join(debug, "deps", "libserde-1a2b.rlib")),
            artifact(join(debug, ".fingerprint", "serde-1a2b", "lib-serde")),
            artifact(join(debug, "build", "ring-3c4d", "out", "generated.rs")),
        ];
        const superseded = artifact(join(debug, "deps", "libserde-0f0f.rlib"));
        const session = join(debug, "incremental", "alpha-9z8y", "s-old-working");
        artifact(join(session, "dep-graph.bin"));
        // Files first, then their folders: writing a file moves its folder's mtime. Folders count by mtime only.
        for (const file of warm) used(file, 5, 600);
        used(superseded, 2 * 24 * 60, 2 * 24 * 60);
        for (const folder of [
            join(debug, ".fingerprint", "serde-1a2b"),
            join(debug, "build", "ring-3c4d", "out"),
            join(debug, "build", "ring-3c4d"),
        ])
            used(folder, 600, 600);
        return { warm, superseded, session };
    };
    const train = clone(alpha);
    clone(beta);
    releaseTrain(box, alpha);
    box.stub("docker", "exit 1");
    box.stub("sccache", "exit 2");
    const full = `[ -e "${train[fullWhile]}" ] || [ -e "${join(beta, "target")}" ]`;
    box.stub("df", `if ${full}; then kb=1048576; else kb=$((100 * 1048576)); fi\n${dfLine(200)}`);
    return { alpha, ...train, beta };
}

describe("a release train's target between two gate runs, under the emergency level (T4023)", () => {
    keeperTest(
        "keeps its warm cache on a relatime mount, loses what nobody read for a day; an idle target goes",
        () => {
            const box = keeperBox();
            const { alpha, warm, superseded, session, beta } = trainBetweenRuns(box, "superseded");
            const target = join(alpha, "target");
            const report = keep(box, linuxMount("rw,relatime"));
            const lines = report.lines.join("\n");
            expect(lines).toContain(`deleted ${join(beta, "target")}, freed `);
            expect(lines).toContain(
                `swept 2 stale or incremental artifacts from ${target} (unused for 1440 min, or incremental, by atime: relatime mount, age of a day or more)`,
            );
            expect(lines).not.toContain(`deleted ${target}`);
            for (const path of warm) expect(existsSync(path)).toBe(true);
            expect(existsSync(superseded)).toBe(false);
            expect(existsSync(session)).toBe(false);
            expect(report.freeAfterGB).toBe(100);
        },
    );

    keeperTest("where atime never tells use (noatime) it loses only incremental output, never its cache", () => {
        const box = keeperBox();
        const { alpha, warm, superseded, session } = trainBetweenRuns(box, "session");
        const target = join(alpha, "target");
        const lines = keep(box, linuxMount("rw,noatime")).lines.join("\n");
        expect(lines).toContain(
            `swept 1 stale or incremental artifacts from ${target} (incremental only, atime cannot tell use (noatime mount))`,
        );
        for (const path of [...warm, superseded]) expect(existsSync(path)).toBe(true);
        expect(existsSync(session)).toBe(false);
    });
});
