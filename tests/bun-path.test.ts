// The bun and PATH the tick and helpers are installed with: never bun's `bun-node-*` temp dirs, and a warning when
// the bun an installed tick runs is gone.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { type Sandbox, sandbox, withCrontab, withSystemd } from "./helpers.ts";

const TAG = "# toli tick";
const linux = { TOLI_PLATFORM: "linux", TOLI_DRY_RUN: "0" };

/**
 * The PATH `bin/toli` sees when run from toli's root: bun prepends a `bun-node-*` temp dir holding bun and node
 * shims (deleted by the next reboot) to the sandbox's stable directories.
 */
function bunNodePath(box: Sandbox): { dir: string; PATH: string } {
    const dir = join(box.root, "bun-node-1a2b3c4d");
    mkdirSync(dir);
    symlinkSync(process.execPath, join(dir, "bun"));
    symlinkSync(process.execPath, join(dir, "node"));
    return { dir, PATH: [dir, box.stubs, dirname(process.execPath), "/usr/bin", "/bin"].join(":") };
}

function expectStableBun(bun: string): void {
    expect(isAbsolute(bun)).toBe(true);
    expect(existsSync(bun)).toBe(true);
}

describe("schedule install run with a bun-node temp dir first on PATH", () => {
    test("launchd: the plist names a stable bun and leaves the temp dir out of PATH", () => {
        const box = sandbox();
        const shim = bunNodePath(box);
        const output = box.ok(["schedule", "install"], {
            env: { TOLI_PLATFORM: "darwin", TOLI_LAUNCH_AGENTS_DIR: box.root, PATH: shim.PATH },
        });
        expect(output).not.toContain(shim.dir);
        expectStableBun([...output.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1] ?? "")[1] ?? "");
    });

    test("crontab: the line names a stable bun and leaves the temp dir out of PATH", () => {
        const box = sandbox();
        const shim = bunNodePath(box);
        withCrontab(box, null);
        const output = box.ok(["schedule", "install"], { env: { TOLI_PLATFORM: "linux", PATH: shim.PATH } });
        const line = output.split("\n").find((entry) => entry.endsWith(TAG)) ?? "";
        expect(line).toContain("PATH=");
        expect(line).not.toContain(shim.dir);
        expectStableBun(/PATH=\S+ (\S+) /.exec(line)?.[1] ?? "");
    });

    test("systemd: the service names a stable bun and leaves the temp dir out of PATH", () => {
        const box = sandbox();
        const shim = bunNodePath(box);
        const systemd = withSystemd(box);
        const output = box.ok(["schedule", "install"], {
            env: { ...systemd.env, TOLI_DRY_RUN: "1", PATH: shim.PATH },
        });
        expect(output).toContain("Environment=PATH=");
        expect(output).not.toContain(shim.dir);
        expectStableBun(/^ExecStart=(\S+) /m.exec(output)?.[1] ?? "");
    });

    test("helpers: no launchd, systemd or crontab unit puts the temp dir on PATH", () => {
        const box = sandbox();
        const shim = bunNodePath(box);
        mkdirSync(join(box.root, "local", "scripts"), { recursive: true });
        const script = join(box.root, "local", "scripts", "sweep");
        writeFileSync(script, "#!/bin/sh\n");
        chmodSync(script, 0o755);
        const helper = { name: "sweep", exec: "local/scripts/sweep", schedule: { every: "15m" } };
        writeFileSync(join(box.root, "local", "helpers.json"), JSON.stringify({ helpers: [helper] }));
        box.stub("crontab", 'case "$1" in -l) exit 1 ;; *) exit 2 ;; esac');
        for (const env of [
            { TOLI_PLATFORM: "darwin" },
            { TOLI_SCHEDULER: "systemd", TOLI_SYSTEMD_USER_DIR: join(box.root, "units") },
            { TOLI_SCHEDULER: "crontab" },
        ]) {
            const output = box.ok(["helper", "install", "sweep"], { env: { ...env, PATH: shim.PATH } });
            expect(output).toContain("PATH");
            expect(output).toContain(dirname(process.execPath));
            expect(output).not.toContain(shim.dir);
        }
    });
});

describe("an installed tick whose bun no longer exists", () => {
    const setup = (): { box: Sandbox; gone: string; bin: string; warning: string } => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const gone = join(box.root, "bun-node-gone", "bun");
        const warning = `the tick runs ${gone}, which no longer exists`;
        return { box, gone, bin: join(box.root, "bin", "toli"), warning };
    };

    function doctorWarnings(box: Sandbox, env: Record<string, string>): string[] {
        const checks = JSON.parse(box.toli(["doctor", "--json"], { env }).stdout) as {
            level: string;
            name: string;
            detail: string;
        }[];
        return checks
            .filter((check) => check.name === "scheduler" && check.level === "warn")
            .map((check) => check.detail);
    }

    test("crontab: schedule status and doctor warn until install rewrites the line", () => {
        const { box, gone, bin, warning } = setup();
        withCrontab(
            box,
            `* * * * * cd ${box.root} && PATH=/usr/bin ${gone} --no-env-file ${bin} job tick >> /dev/null 2>&1 ${TAG}\n`,
        );
        expect(box.ok(["schedule", "status"], { env: linux })).toContain(`warn: ${warning}`);
        expect(JSON.parse(box.ok(["schedule", "status", "--json"], { env: linux }))).toMatchObject({
            otherBin: null,
            missingBun: gone,
        });
        expect(doctorWarnings(box, linux)).toEqual([expect.stringContaining(warning)]);
        box.ok(["schedule", "install"], { env: linux });
        expect(box.ok(["schedule", "status"], { env: linux })).not.toContain("warn");
        expect(doctorWarnings(box, linux)).toEqual([]);
    });

    test("launchd: schedule status and doctor warn", () => {
        const { box, gone, bin, warning } = setup();
        box.stub("launchctl", "exit 0");
        const darwin = { TOLI_PLATFORM: "darwin", TOLI_DRY_RUN: "0", TOLI_LAUNCH_AGENTS_DIR: box.root };
        writeFileSync(
            join(box.root, "com.toli.tick.plist"),
            `<plist><array>\n<string>${gone}</string>\n<string>--no-env-file</string>\n<string>${bin}</string>\n</array></plist>\n`,
        );
        expect(box.ok(["schedule", "status"], { env: darwin })).toContain(`warn: ${warning}`);
        expect(doctorWarnings(box, darwin)).toEqual([expect.stringContaining(warning)]);
    });

    test("systemd: schedule status and doctor warn", () => {
        const { box, gone, bin, warning } = setup();
        const systemd = withSystemd(box);
        box.ok(["schedule", "install"], { env: systemd.env });
        expect(box.ok(["schedule", "status"], { env: systemd.env })).not.toContain("warn");
        writeFileSync(
            join(systemd.units, "toli-tick.service"),
            `[Service]\nExecStart=${gone} --no-env-file ${bin} job tick\n`,
        );
        expect(box.ok(["schedule", "status"], { env: systemd.env })).toContain(`warn: ${warning}`);
        expect(doctorWarnings(box, systemd.env)).toEqual([expect.stringContaining(warning)]);
    });
});

describe("the bin/toli launcher", () => {
    test("appends the bun it found to PATH, keeping the caller's order first", () => {
        const box = sandbox();
        // Line 2 of bin/toli is the shell prelude; under it, a script that prints the PATH bun was started with.
        const prelude = readFileSync(join(import.meta.dir, "..", "bin", "toli"), "utf8")
            .split("\n")
            .slice(0, 2);
        const script = join(box.root, "launcher");
        writeFileSync(script, `${[...prelude, "console.log(process.env.PATH);"].join("\n")}\n`);
        const home = join(box.root, "home");
        mkdirSync(join(home, ".bun", "bin"), { recursive: true });
        symlinkSync(process.execPath, join(home, ".bun", "bin", "bun"));
        const first = join(box.root, "first");
        mkdirSync(first);
        // No bun on this PATH, so the launcher takes $HOME/.bun/bin/bun.
        const PATH = [first, "/usr/bin", "/bin"].join(":");
        const run = Bun.spawnSync(["/bin/sh", script], { env: { HOME: home, PATH } });
        expect(run.stderr.toString()).toBe("");
        expect(run.stdout.toString().trim()).toBe(`${PATH}:${join(home, ".bun", "bin")}`);
    });

    test("does not append bun's folder again when PATH already holds it", () => {
        const box = sandbox();
        const prelude = readFileSync(join(import.meta.dir, "..", "bin", "toli"), "utf8")
            .split("\n")
            .slice(0, 2);
        const script = join(box.root, "launcher");
        writeFileSync(script, `${[...prelude, "console.log(process.env.PATH);"].join("\n")}\n`);
        // bun is found on PATH (command -v), so its folder is already there.
        const bunDir = join(box.root, "bun-bin");
        mkdirSync(bunDir);
        symlinkSync(process.execPath, join(bunDir, "bun"));
        const PATH = [bunDir, "/usr/bin", "/bin"].join(":");
        const run = Bun.spawnSync(["/bin/sh", script], { env: { HOME: join(box.root, "home"), PATH } });
        expect(run.stderr.toString()).toBe("");
        expect(run.stdout.toString().trim()).toBe(PATH);
    });
});

describe("bin/toli on a machine without bun", () => {
    const bin = join(import.meta.dir, "..", "bin");
    // The launcher also tries these fixed install paths; a host that has bun there never reaches the no-bun path.
    const hostBun = ["/opt/homebrew/bin/bun", "/usr/local/bin/bun"].some((path) => existsSync(path));

    /** A sandbox copy of bin/toli and bin/no-bun, a HOME with no ~/.bun, and a PATH with no bun but git's. */
    function noBun(): { toli: string; noBunScript: string; env: Record<string, string>; git: string } {
        const box = sandbox();
        mkdirSync(join(box.root, "bin"));
        const toli = join(box.root, "bin", "toli");
        const noBunScript = join(box.root, "bin", "no-bun");
        writeFileSync(toli, readFileSync(join(bin, "toli"), "utf8"));
        writeFileSync(noBunScript, readFileSync(join(bin, "no-bun"), "utf8"));
        const git = Bun.which("git") ?? "";
        const tools = join(box.root, "tools");
        mkdirSync(tools);
        symlinkSync(git, join(tools, "git"));
        for (const tool of ["dirname", "sed"]) {
            const found = Bun.which(tool);
            if (found) symlinkSync(found, join(tools, tool));
        }
        return { toli, noBunScript, env: { HOME: join(box.root, "home"), PATH: tools }, git: join(tools, "git") };
    }

    test.skipIf(hostBun)("the launcher prints the one-line bun install and exits 127", () => {
        const { toli, env } = noBun();
        const run = Bun.spawnSync(["/bin/sh", toli, "version"], { env });
        expect(run.exitCode).toBe(127);
        const stderr = run.stderr.toString();
        expect(stderr).toContain("toli: bun is not installed");
        expect(stderr).toContain("curl -fsSL https://bun.sh/install | bash");
        expect(stderr).toContain("bin/toli setup status");
        expect(run.stdout.toString()).toBe("");
    });

    test.skipIf(hostBun)("setup status runs through the launcher and shows bun as the first step", () => {
        const { toli, env } = noBun();
        const run = Bun.spawnSync(["/bin/sh", toli, "setup", "status"], { env });
        expect(run.exitCode).toBe(0);
        expect(run.stdout.toString()).toContain("missing  tools - Bun and git: bun not found");
    });

    test("setup status: the tools step is missing, its fix the bun install, the rest waits for bun", () => {
        const { noBunScript, env, git } = noBun();
        const run = Bun.spawnSync(["/bin/sh", noBunScript, "setup", "status"], { env });
        expect(run.exitCode).toBe(0);
        expect(run.stderr.toString()).toBe("");
        const lines = run.stdout.toString().split("\n");
        expect(lines[0]).toBe('toli setup: bun is missing, so only the first step is checked - say "set up toli"');
        expect(lines).toContain(
            `missing  tools - Bun and git: bun not found (PATH, ~/.bun/bin, /opt/homebrew/bin, /usr/local/bin); git ${git}`,
        );
        expect(lines).toContain(
            "           jawan: curl -fsSL https://bun.sh/install | bash (Linux needs unzip first; macOS also: brew install oven-sh/bun/bun), then: bun install --production --frozen-lockfile && bin/toli setup status",
        );
    });

    test("setup status --json: one missing tools item, so setup reads it the same way", () => {
        const { noBunScript, env, git } = noBun();
        const run = Bun.spawnSync(["/bin/sh", noBunScript, "setup", "status", "--json"], { env });
        expect(run.exitCode).toBe(0);
        const status = JSON.parse(run.stdout.toString()) as {
            remaining: number;
            items: Array<{ id: string; status: string; who: string; detail: string; fix: string }>;
            notice: null;
        };
        expect(status.remaining).toBe(1);
        expect(status.notice).toBeNull();
        expect(status.items).toHaveLength(1);
        expect(status.items[0]).toMatchObject({ id: "tools", status: "missing", who: "jawan" });
        expect(status.items[0]?.detail).toContain(`git ${git}`);
        expect(status.items[0]?.fix).toStartWith("curl -fsSL https://bun.sh/install | bash");
    });

    test("without git either, the tools step names both", () => {
        const { noBunScript, env } = noBun();
        const run = Bun.spawnSync(["/bin/sh", noBunScript, "setup", "status"], {
            env: { ...env, PATH: "/nonexistent" },
        });
        expect(run.stdout.toString()).toContain(
            "bun not found (PATH, ~/.bun/bin, /opt/homebrew/bin, /usr/local/bin); git is not on PATH",
        );
        expect(run.stdout.toString()).toContain(
            "then install git (macOS: xcode-select --install; Debian/Ubuntu: sudo apt install git)",
        );
    });
});
