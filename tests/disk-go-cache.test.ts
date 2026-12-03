// The disk keeper's machine-wide compiler caches (src/fleet/disk-caches.ts) under the floor: Go's build cache goes
// whole (`go clean -cache`) unless a go build is live, a heavy-build slot is held or a gate runs (T1481), or a running
// jawan or live native jawan's task worktree works in a Go project (T1424), and sccache's local cache is trimmed to
// capacity.sccacheCapGB (default 10 GB) when that is under sccache's own cap, each reported on its own line (T101).
// With capacity.diskKeep false they are only reported, in the low-disk alert.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../src/core/config.ts";
import type { KeepReport } from "../src/fleet/disk.ts";
import { DEFAULT_SCCACHE_CAP_GB, sccacheCapGB } from "../src/fleet/disk-caches.ts";
import { dfLine, holdLock, keeperBox, keeperTest, releaseTrain, runningJawan, setCapacity } from "./disk-fixture.ts";
import { type Sandbox, tempDir, withProject } from "./helpers.ts";

const MIB = 1024 * 1024;
/** sccache's own cap in the stub's stats: far over what is in it, so only capacity.sccacheCapGB trims. */
const OWN_CAP = "40 GiB";
/** capacity.sccacheCapGB of 2 MiB, so two of the four 1 MiB entries go. */
const CAP_GB = 2 / 1024;
/** Go's build cache in the fixture: over the 8 MiB under which the keeper leaves it alone. */
const GO_CACHE_BYTES = 16 * MIB;

type Caches = { box: Sandbox; goCache: string; sccacheDir: string; entries: string[]; goCalls: string };

/**
 * A machine 1 GB free on a 200 GB disk (floor 30) until Go's build cache is cleaned, then 100 GB free; a stub `go`
 * that logs each call and empties its cache on `clean -cache`; a stub `sccache` whose local cache holds four 1 MiB
 * entries, oldest first in `entries`. Go's build cache holds one object of `goBytes`.
 */
function caches(capacity: Record<string, number | boolean>, goBytes = GO_CACHE_BYTES): Caches {
    const box = keeperBox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    setCapacity(box, { diskKeepGB: 30, sccacheCapGB: CAP_GB, ...capacity });
    const root = realpathSync(box.root);
    const goCache = join(root, ".go-build");
    const object = join(goCache, "ab", "abcdef-d");
    mkdirSync(join(goCache, "ab"), { recursive: true });
    writeFileSync(object, Buffer.alloc(goBytes));
    const goCalls = join(root, ".go-calls");
    box.stub(
        "go",
        `echo "$*" >> "${goCalls}"
case "$*" in
"env GOCACHE") echo "${goCache}" ;;
"clean -cache") rm -rf "${goCache}"/* ;;
*) exit 2 ;;
esac`,
    );
    box.stub("df", `if [ -e "${object}" ]; then kb=1048576; else kb=${100 * 1048576}; fi\n${dfLine(200)}`);
    const sccacheDir = join(root, ".sccache");
    const entries = [0, 1, 2, 3].map((n) => {
        const entry = join(sccacheDir, String(n), `entry-${n}`);
        mkdirSync(join(sccacheDir, String(n)), { recursive: true });
        writeFileSync(entry, Buffer.alloc(MIB));
        const seconds = Date.now() / 1000 - (4 - n) * 3600;
        utimesSync(entry, seconds, seconds);
        return entry;
    });
    box.stub(
        "sccache",
        `[ "$1" = "--show-stats" ] || exit 2
cat <<'EOF'
Cache location                  Local disk: "${sccacheDir}"
Cache size                           4 MiB
Max cache size                       ${OWN_CAP}
EOF`,
    );
    return { box, goCache, sccacheDir, entries, goCalls };
}

/** A fake Linux /proc holding `processes`, each owned by this user: its `comm` and, when given, its `exe`. */
function fakeProc(processes: { pid: number; comm: string; exe?: string }[]): string {
    const proc = tempDir("proc");
    for (const { pid, comm, exe } of processes) {
        mkdirSync(join(proc, String(pid)));
        writeFileSync(join(proc, String(pid), "comm"), `${comm}\n`);
        if (exe !== undefined) symlinkSync(exe, join(proc, String(pid), "exe"));
    }
    return proc;
}

function keep(
    box: Sandbox,
    proc: string,
    extra: string[] = [],
): { report: KeepReport; lines: string; goCalls: (file: string) => string } {
    const env = { TOLI_DRY_RUN: "0", TOLI_PLATFORM: "linux", TOLI_PROC_DIR: proc };
    const report = JSON.parse(box.ok(["disk", "keep", "--json", ...extra], { env })) as KeepReport;
    const goCalls = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");
    return { report, lines: report.lines.join("\n"), goCalls };
}

/** A folder under the sandbox, a Go project when `goModule`: a module two folders down, as gopro's `backend/<svc>`. */
function checkout(box: Sandbox, name: string, goModule: boolean): string {
    const dir = join(realpathSync(box.root), "checkouts", name);
    mkdirSync(join(dir, "backend", "svc"), { recursive: true });
    if (goModule) writeFileSync(join(dir, "backend", "svc", "go.mod"), "module example.com/svc\n");
    return dir;
}

describe("the disk keeper's compiler caches under the floor", () => {
    keeperTest("trims sccache to capacity.sccacheCapGB and cleans Go's build cache, each on its own line", () => {
        const { box, goCache, sccacheDir, entries, goCalls } = caches({});
        const { report, lines, goCalls: calls } = keep(box, fakeProc([]));
        expect(report.lines).toContain(
            `trimmed sccache ${sccacheDir}: 2 oldest entries, 4.0 MiB -> 2.0 MiB (cap 2.0 MiB: capacity.sccacheCapGB; its own 40.0 GiB)`,
        );
        expect(report.lines).toContain(`cleaned go build cache ${goCache} (go clean -cache): 16.0 MiB`);
        expect(calls(goCalls)).toContain("clean -cache");
        expect(entries.map((entry) => existsSync(entry))).toEqual([false, false, true, true]);
        expect(existsSync(join(goCache, "ab", "abcdef-d"))).toBe(false);
        expect(lines).toContain("done: free 1.0 GB -> 100.0 GB");
    });

    keeperTest("leaves Go's build cache alone while a go build is live, and says which", () => {
        const { box, goCache, goCalls } = caches({});
        const go = keep(box, fakeProc([{ pid: 4401, comm: "go" }]));
        expect(go.report.lines).toContain("go build cache: skipped (go (pid 4401) is running)");
        const compile = keep(
            box,
            fakeProc([{ pid: 4402, comm: "compile", exe: "/usr/lib/go/pkg/tool/linux_amd64/compile" }]),
        );
        expect(compile.report.lines).toContain("go build cache: skipped (compile (pid 4402) is running)");
        expect(go.goCalls(goCalls)).not.toContain("clean");
        expect(existsSync(join(goCache, "ab", "abcdef-d"))).toBe(true);
        // A program merely named like a go tool, outside a go toolchain, is no go build.
        const other = keep(box, fakeProc([{ pid: 4403, comm: "link", exe: "/usr/bin/link" }]));
        expect(other.report.lines).toContain(`cleaned go build cache ${goCache} (go clean -cache): 16.0 MiB`);
    });

    keeperTest("leaves Go's build cache alone while a heavy-build slot is held (T1481)", () => {
        const { box, goCache, goCalls } = caches({});
        const slots = join(box.root, "state", "build-slots");
        mkdirSync(slots, { recursive: true });
        const slot = join(slots, "1.lock");
        // Its holder's record, as `withBuildSlot` writes it; between two go commands no go process runs.
        const holder = { pid: process.pid, cwd: box.root, targetDir: null, beside: [] };
        writeFileSync(slot, `${JSON.stringify(holder)}\n`);
        const release = holdLock(slot);
        try {
            const held = keep(box, fakeProc([]));
            expect(held.report.lines).toContain(
                `go build cache: skipped (heavy-build slot 1 (pid ${process.pid}) is live)`,
            );
            expect(held.goCalls(goCalls)).not.toContain("clean");
            expect(existsSync(join(goCache, "ab", "abcdef-d"))).toBe(true);
        } finally {
            release();
        }
        // The slot freed, nothing holds the cache any more.
        const free = keep(box, fakeProc([]));
        expect(free.report.lines).toContain(`cleaned go build cache ${goCache} (go clean -cache): 16.0 MiB`);
    });

    keeperTest("leaves Go's build cache alone while a gate runs (T1481)", () => {
        const { box, goCache, goCalls } = caches({});
        const gates = join(box.root, "state", "gates", "beta");
        mkdirSync(gates, { recursive: true });
        const record = { project: "beta", sha: "a".repeat(40), tree: "b".repeat(40), recipe: "just test" };
        const running = { ...record, dir: box.root, status: "running", pid: process.pid, startedAt: "", endedAt: null };
        const file = join(gates, `${"b".repeat(40)}-0123456789abcdef.json`);
        writeFileSync(file, JSON.stringify(running));
        const gate = keep(box, fakeProc([]));
        expect(gate.report.lines).toContain(`go build cache: skipped (gate of beta (pid ${process.pid}) is live)`);
        expect(gate.goCalls(goCalls)).not.toContain("clean");
        expect(existsSync(join(goCache, "ab", "abcdef-d"))).toBe(true);
        // The gate passed: its record is no longer running, so the cache goes.
        writeFileSync(file, JSON.stringify({ ...running, status: "passed", endedAt: "" }));
        const ended = keep(box, fakeProc([]));
        expect(ended.report.lines).toContain(`cleaned go build cache ${goCache} (go clean -cache): 16.0 MiB`);
    });

    keeperTest("leaves Go's build cache alone while a jawan works in a Go project (T1424)", () => {
        const { box, goCache, goCalls } = caches({});
        const jawan = "jawan j-20261105-000000-test";
        // Its folder is a Go project: a module two folders down.
        const gopro = checkout(box, "gopro", true);
        runningJawan(box, "gopro", gopro);
        const inFolder = keep(box, fakeProc([]));
        expect(inFolder.report.lines).toContain(
            `go build cache: skipped (${gopro}, a Go project: ${jawan} works in it)`,
        );
        // Its folder is not, but its project's main clone is.
        const clone = realpathSync(withProject(box, "alpha"));
        writeFileSync(join(clone, "go.work"), "go 1.22\n");
        runningJawan(box, "alpha", checkout(box, "notes", false));
        const onProject = keep(box, fakeProc([]));
        expect(onProject.report.lines).toContain(
            `go build cache: skipped (${clone}, a Go project: ${jawan} works on alpha)`,
        );
        expect(onProject.goCalls(goCalls)).not.toContain("clean");
        expect(existsSync(join(goCache, "ab", "abcdef-d"))).toBe(true);
        // A jawan in a project without Go leaves the cache to be cleaned.
        runningJawan(box, "webapp", checkout(box, "webapp", false));
        const plain = keep(box, fakeProc([]));
        expect(plain.report.lines).toContain(`cleaned go build cache ${goCache} (go clean -cache): 16.0 MiB`);
    });

    keeperTest(
        "leaves Go's build cache alone while a live native jawan's task worktree is a Go project (T1424)",
        () => {
            const { box, goCache, goCalls } = caches({});
            const clone = realpathSync(withProject(box, "alpha"));
            writeFileSync(join(clone, "go.mod"), "module example.com/alpha\n");
            releaseTrain(box, clone);
            const held = keep(box, fakeProc([]));
            expect(held.report.lines).toContain(
                `go build cache: skipped (${clone}, a Go project: T1's jawan AlphaTrain works in it)`,
            );
            expect(held.goCalls(goCalls)).not.toContain("clean");
            expect(existsSync(join(goCache, "ab", "abcdef-d"))).toBe(true);
        },
    );

    keeperTest("a dry run only says what it would trim and clean", () => {
        const { box, goCache, sccacheDir, entries, goCalls } = caches({});
        const { report, goCalls: calls } = keep(box, fakeProc([]), ["--dry-run"]);
        expect(report.lines).toContain(
            `would trim sccache ${sccacheDir}: 2 oldest entries, 4.0 MiB -> 2.0 MiB (cap 2.0 MiB: capacity.sccacheCapGB; its own 40.0 GiB)`,
        );
        expect(report.lines).toContain(`would clean go build cache ${goCache} (go clean -cache): 16.0 MiB`);
        expect(calls(goCalls)).not.toContain("clean");
        expect(entries.every((entry) => existsSync(entry))).toBe(true);
    });

    keeperTest("leaves a near-empty Go build cache alone, tick after tick", () => {
        // A cache `go clean -cache` already emptied: cleaning it again frees nothing, so no tick runs it (T1131).
        const { box, goCache, goCalls } = caches({}, 64 * 1024);
        for (const tick of [1, 2, 3]) {
            const { report, goCalls: calls } = keep(box, fakeProc([]));
            expect(report.lines).toContain(`go build cache: skipped (${goCache} holds 0.1 MiB, under 8.0 MiB)`);
            expect(`tick ${tick}: ${calls(goCalls)}`).not.toContain("clean -cache");
        }
        expect(existsSync(join(goCache, "ab", "abcdef-d"))).toBe(true);
    });

    keeperTest("over the floor neither cache is touched", () => {
        const { box, entries, goCalls } = caches({ diskKeepGB: 0 });
        const { report, goCalls: calls } = keep(box, fakeProc([]));
        expect(report.ran).toBe(false);
        expect(calls(goCalls)).toBe("");
        expect(entries.every((entry) => existsSync(entry))).toBe(true);
    });
});

describe("the compiler caches with capacity.diskKeep false", () => {
    keeperTest("the low-disk alert reports them on their own lines and deletes nothing", () => {
        const { box, goCache, sccacheDir, entries, goCalls } = caches({ diskKeep: false });
        const env = { TOLI_DRY_RUN: "0", TOLI_PLATFORM: "linux", TOLI_PROC_DIR: fakeProc([]) };
        const posted = box.ok(["disk", "alert"], { env });
        const body = readFileSync(posted.trim().replace(/^disk alert: /, ""), "utf8");
        expect(body).toContain(
            `- would trim sccache ${sccacheDir}: 2 oldest entries, 4.0 MiB -> 2.0 MiB (cap 2.0 MiB: capacity.sccacheCapGB; its own 40.0 GiB)`,
        );
        expect(body).toContain(`- would clean go build cache ${goCache} (go clean -cache): 16.0 MiB`);
        expect(readFileSync(goCalls, "utf8")).not.toContain("clean");
        expect(entries.every((entry) => existsSync(entry))).toBe(true);
    });
});

describe("capacity.sccacheCapGB", () => {
    // As config/machine.json reads it: parsed JSON, so a test can hold the invalid values a hand edit leaves.
    const machine = (capacity: Record<string, unknown>): Machine =>
        JSON.parse(JSON.stringify({ name: "m1", role: "coordinator", capacity })) as Machine;
    test("defaults to 10 GB and takes any positive number", () => {
        expect(DEFAULT_SCCACHE_CAP_GB).toBe(10);
        expect(sccacheCapGB(machine({}))).toBe(10);
        expect(sccacheCapGB(machine({ sccacheCapGB: 25 }))).toBe(25);
    });
    test("refuses zero, a negative number or anything not a number", () => {
        for (const value of [0, -1, "10", null])
            expect(() => sccacheCapGB(machine({ sccacheCapGB: value }))).toThrow(
                "config/machine.json capacity.sccacheCapGB must be a positive number",
            );
    });
});
