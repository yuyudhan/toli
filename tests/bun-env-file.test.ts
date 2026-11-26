// Every Bun toli starts itself runs with --no-env-file (src/core/bun-argv.ts): Bun otherwise loads the `.env` in its
// working directory into process.env, and the commands that Bun starts inherit it. The detached gate runner and jawan
// supervisor start in toli's root, so its `.env` (forge credentials) reached every gate recipe and jawan.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import guard, { bunSpawnsWithoutFlag, launcherWithoutFlag } from "../scripts/guard/bun-env-file.ts";
import { collectScope } from "../scripts/guard-lib.ts";
import { NO_ENV_FILE } from "../src/core/bun-argv.ts";
import { captureLoginEnv } from "../src/core/login-env.ts";
import { recipe, records, setup } from "./gate-fixture.ts";
import { type Sandbox, TOLI_BIN, tempDir, withCrontab, withSystemd } from "./helpers.ts";
import { brief, coordinator, type Run, waitFor } from "./jawan-fixture.ts";

// Gates and jawans run real detached processes and are waited on.
setDefaultTimeout(60_000);

const PROBE = "TOLI_ENV_FILE_PROBE";
const SEEN = `probe=\${${PROBE}-absent}`;

/**
 * A probe `.env` in the sandbox root, where the gate runner and the supervisor start. bin/toli itself is run from an
 * empty directory, so only a Bun that toli starts in the root could load it.
 */
function probeEnv(box: Sandbox): string {
    writeFileSync(join(box.root, ".env"), `${PROBE}=leaked\n`);
    return tempDir("bun-env-cwd");
}

describe("no .env reaches the commands toli's own Bun processes run", () => {
    test("a gate recipe run by the detached gate runner", () => {
        const { box } = setup();
        const cwd = probeEnv(box);
        const verify = recipe(box, "verify", `echo "${SEEN}"`);
        box.ok(["gate", "run", "app", "--recipe", verify], { cwd });
        const [record] = records(box);
        expect(record?.status).toBe("passed");
        const log = readFileSync(record?.log ?? "", "utf8");
        expect(log).toContain("probe=absent");
        expect(log).not.toContain("leaked");
    });

    test("a jawan's harness started by the detached supervisor", async () => {
        const box = coordinator();
        const cwd = probeEnv(box);
        box.stub("omp", `cat > /dev/null; echo "${SEEN}"`);
        const started = JSON.parse(
            box.ok(["spawn", "--harness", "omp", "--brief", brief(box), "--cwd", cwd, "--json"], { cwd }),
        ) as Run;
        const done = await waitFor(box, started.id, (run) => run.status === "done");
        expect(readFileSync(done.logPath, "utf8")).toBe("probe=absent\n");
    });

    test("the login-shell capture, which runs Bun in HOME", () => {
        const home = tempDir("bun-env-home");
        writeFileSync(join(home, ".env"), `${PROBE}=leaked\n`);
        const capture = captureLoginEnv({ HOME: home, SHELL: "/bin/sh", PATH: process.env.PATH });
        if ("error" in capture) throw new Error(`login capture failed: ${capture.error}`);
        expect(capture.env.HOME).toBe(home);
        expect(capture.env[PROBE]).toBeUndefined();
    });
});

describe("the scheduled tick runs Bun with the flag", () => {
    const linux = { TOLI_PLATFORM: "linux", TOLI_DRY_RUN: "0" };

    test("crontab: the line passes it, and a gone bun before it is still found", () => {
        const box = coordinator();
        const file = withCrontab(box, null);
        box.ok(["schedule", "install"], { env: linux });
        const bin = join(box.root, "bin", "toli");
        expect(readFileSync(file, "utf8")).toContain(` ${NO_ENV_FILE} ${bin} job tick`);
        const gone = join(box.root, "gone", "bun");
        writeFileSync(file, `* * * * * cd ${box.root} && ${gone} ${NO_ENV_FILE} ${bin} job tick # toli tick\n`);
        expect(JSON.parse(box.ok(["schedule", "status", "--json"], { env: linux }))).toMatchObject({
            otherBin: null,
            missingBun: gone,
        });
    });

    test("systemd: tick and lead units pass it, and a gone bun before it is still found", () => {
        const box = coordinator();
        const systemd = withSystemd(box);
        box.ok(["schedule", "install"], { env: systemd.env });
        box.ok(["lead", "install"], { env: systemd.env });
        const bin = join(box.root, "bin", "toli");
        const tick = readFileSync(join(systemd.units, "toli-tick.service"), "utf8");
        expect(tick).toMatch(new RegExp(`^ExecStart=\\S+ ${NO_ENV_FILE} ${bin} job tick$`, "m"));
        const lead = readFileSync(join(systemd.units, "toli-lead.service"), "utf8");
        expect(lead).toMatch(new RegExp(`^ExecStart=\\S+ ${NO_ENV_FILE} ${bin} lead run$`, "m"));
        const gone = join(box.root, "gone", "bun");
        writeFileSync(
            join(systemd.units, "toli-tick.service"),
            `[Service]\nExecStart=${gone} ${NO_ENV_FILE} ${bin} job tick\n`,
        );
        expect(JSON.parse(box.ok(["schedule", "status", "--json"], { env: systemd.env }))).toMatchObject({
            missingBun: gone,
        });
    });

    test("launchd: the plist passes it right after bun", () => {
        const box = coordinator();
        const output = box.ok(["schedule", "install"], {
            env: { TOLI_PLATFORM: "darwin", TOLI_LAUNCH_AGENTS_DIR: box.root },
        });
        expect(output).toContain(
            `<string>${NO_ENV_FILE}</string>\n        <string>${join(box.root, "bin", "toli")}</string>`,
        );
    });
});

describe("the bun-env-file guard", () => {
    test("flags the running Bun named outside src/core/bun-argv.ts, and a scheduler bun not given to bunArgv", () => {
        const text = [
            'spawnChild(process.execPath, [TOLI_SCRIPT, "gate", "runner", file], { env });',
            "const argv = [process.execPath, TOLI_SCRIPT];",
            "program: [bunPath(), paths.toliBin(), 'job', 'tick'],",
            "const [bun, ...args] = bunArgv([TOLI_SCRIPT, 'run']);",
            "program: bunArgv([paths.toliBin(), 'job', 'tick'], bunPath()),",
            "const dirs = [dirname(bunPath())];",
        ].join("\n");
        expect(bunSpawnsWithoutFlag("src/x.ts", text).map((violation) => violation.line)).toEqual([1, 2, 3]);
        expect(bunSpawnsWithoutFlag("src/core/bun-argv.ts", "return [process.execPath];")).toEqual([]);
    });

    test("the launcher line must exec bun with --no-env-file", () => {
        const launcher = readFileSync(TOLI_BIN, "utf8");
        expect(launcherWithoutFlag(launcher)).toEqual([]);
        expect(launcherWithoutFlag(launcher.replace(' --no-env-file "$0"', ' "$0"'))).toEqual([
            { path: "bin/toli", line: 2, message: 'the launcher line must run `exec "$b" --no-env-file "$0" "$@"`' },
        ]);
        const unflagged = guard.run([{ path: "bin/toli", text: launcher.replace(' --no-env-file "$0"', ' "$0"') }]);
        expect(unflagged.map((violation) => violation.path)).toEqual(["bin/toli"]);
    });

    test("the tree passes it", () => {
        expect(guard.run(collectScope({}).files)).toEqual([]);
    });
});
