// Every name Bun auto-loads, under every NODE_ENV: `.env` always, `.env.<NODE_ENV>` (development when NODE_ENV is
// unset), `.env.local` (skipped under test). tests/bun-env-file.test.ts plants only `.env`; a start that kept
// --no-env-file off would still pass there when only the mode-specific names leak, which is how
// `bin/toli build-slot -- <cmd>` handed a project its `.env.development` (T204). Each test plants all the names and
// runs under each mode, so a Bun start without the flag fails on at least one name.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureLoginEnv } from "../src/core/login-env.ts";
import { slotBox, start } from "./build-slot-fixture.ts";
import { recipe, records, setup } from "./gate-fixture.ts";
import { TOLI_BIN, tempDir, withProject } from "./helpers.ts";
import { brief, coordinator, type Run, waitFor } from "./jawan-fixture.ts";

// Gates and jawans run real detached processes and are waited on.
setDefaultTimeout(60_000);

/** Every `.env*` name Bun loads under some NODE_ENV in MODES. */
const ENV_FILES = [".env", ".env.development", ".env.production", ".env.test", ".env.local"];
/** Each NODE_ENV a caller may run under (absent reads as development; `bun test` itself sets `test`). */
const MODES = ["development", "production", "test"];
const PREFIX = "TOLI_NAMES_PROBE_";

/** The variable `file` sets: `.env.local` sets TOLI_NAMES_PROBE_ENV_LOCAL. */
const probe = (file: string): string => `${PREFIX}${file.slice(1).replaceAll(".", "_").toUpperCase()}`;
const ALL_PROBES = ENV_FILES.map(probe).sort();

const modeEnv = (mode: string): Record<string, string> => ({ NODE_ENV: mode });

function plantEnvFiles(dir: string): void {
    for (const file of ENV_FILES) writeFileSync(join(dir, file), `${probe(file)}=leaked\n`);
}

/** The probe names an `env` dump in `file` holds, sorted. */
function leaked(file: string): string[] {
    return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.startsWith(PREFIX))
        .map((line) => line.slice(0, line.indexOf("=")))
        .sort();
}

/** The sandbox's own toli root, which the detached gate runner and supervisor start in, holding every file. */
function planted(box: { root: string }): string {
    plantEnvFiles(box.root);
    // bin/toli itself starts in an empty folder, so only a Bun toli starts in its root could load them.
    return tempDir("bun-names-cwd");
}

describe("every .env name, under every NODE_ENV", () => {
    test("control: a plain Bun in the folder loads every name across the modes", () => {
        const dir = tempDir("bun-names");
        plantEnvFiles(dir);
        const seen = MODES.flatMap((mode) => {
            const proc = Bun.spawnSync(
                [process.execPath, "-e", "process.stdout.write(Object.keys(process.env).join('\\n'))"],
                {
                    cwd: dir,
                    env: { ...process.env, ...modeEnv(mode) },
                    stdout: "pipe",
                    stderr: "pipe",
                },
            );
            return proc.stdout.toString().split("\n");
        });
        expect([...new Set(seen.filter((name) => name.startsWith(PREFIX)))].sort()).toEqual(ALL_PROBES);
    });

    test("build-slot, through the launcher, hands the command none of the checkout's files", async () => {
        const { box } = slotBox(1, 2);
        const checkout = withProject(box, "app");
        plantEnvFiles(checkout);
        for (const mode of MODES) {
            const out = join(box.root, `slot-${mode}.env`);
            const run = await start(
                box,
                [TOLI_BIN, "build-slot", "--", "sh", "-c", `env > '${out}'`],
                modeEnv(mode),
                checkout,
            ).done;
            expect({ mode, code: run.code, stderr: run.stderr }).toEqual({ mode, code: 0, stderr: "" });
            expect({ mode, leaked: leaked(out) }).toEqual({ mode, leaked: [] });
        }
    }, 120_000);

    test("a gate recipe, run by the detached gate runner in toli's root", () => {
        const { box } = setup();
        const cwd = planted(box);
        for (const mode of MODES) {
            const out = join(box.root, `gate-${mode}.env`);
            const verify = recipe(box, `verify-${mode}`, `env > '${out}'`);
            box.ok(["gate", "run", "app", "--recipe", verify], { cwd, env: modeEnv(mode) });
            expect(records(box).map((record) => record.status)).not.toContain("failed");
            expect({ mode, leaked: leaked(out) }).toEqual({ mode, leaked: [] });
        }
    });

    test("a jawan's harness, started by the detached supervisor in toli's root", async () => {
        const box = coordinator();
        const clone = withProject(box, "app");
        const cwd = planted(box);
        for (const mode of MODES) {
            const out = join(box.root, `harness-${mode}.env`);
            box.stub("omp", `cat > /dev/null; env > '${out}'`);
            const started = JSON.parse(
                box.ok(["spawn", "--harness", "omp", "--brief", brief(box), "--cwd", clone, "--json"], {
                    cwd,
                    env: modeEnv(mode),
                }),
            ) as Run;
            await waitFor(box, started.id, (run) => run.status === "done");
            expect({ mode, leaked: leaked(out) }).toEqual({ mode, leaked: [] });
        }
    });

    test("the login-shell capture, which runs Bun in HOME", () => {
        const home = tempDir("bun-names-home");
        plantEnvFiles(home);
        for (const mode of MODES) {
            const capture = captureLoginEnv({
                HOME: home,
                SHELL: "/bin/sh",
                PATH: process.env.PATH,
                ...modeEnv(mode),
            });
            if ("error" in capture) throw new Error(`login capture failed: ${capture.error}`);
            const names = Object.keys(capture.env)
                .filter((name) => name.startsWith(PREFIX))
                .sort();
            expect({ mode, leaked: names }).toEqual({ mode, leaked: [] });
        }
    });
});
