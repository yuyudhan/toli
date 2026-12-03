// The OS schedulers behind the tick (schedule.ts) and the helpers (src/helpers/): which one this machine uses, and
// the systemd --user and crontab primitives both share (launchd's are in launchd.ts).
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { platform, type RunResult, run, ToliError, writeTextAtomic } from "../core/util.ts";

/** `TOLI_DRY_RUN=1`: print what would be written and run, touching nothing. */
export function dryRun(): boolean {
    return process.env.TOLI_DRY_RUN === "1";
}

/** What runs the tick and the helpers here: launchd on macOS, systemd --user on Linux when it works, else crontab. */
export type Scheduler = "launchd" | "systemd" | "crontab";

/** `TOLI_SCHEDULER` forces one (tests, or a Linux box whose systemd user session is unusable). */
export function osScheduler(): Scheduler {
    const forced = process.env.TOLI_SCHEDULER;
    if (forced === "launchd" || forced === "systemd" || forced === "crontab") return forced;
    if (forced !== undefined && forced !== "")
        throw new ToliError(`TOLI_SCHEDULER must be launchd, systemd or crontab (got "${forced}")`);
    if (platform() === "darwin") return "launchd";
    return run(systemctl("show-environment")).code === 0 ? "systemd" : "crontab";
}

/** Where systemd user units live; `TOLI_SYSTEMD_USER_DIR` overrides for tests. */
export function systemdUserDir(): string {
    const override = process.env.TOLI_SYSTEMD_USER_DIR;
    if (override) return override;
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
}

export function systemctl(...args: string[]): string[] {
    return ["systemctl", "--user", ...args];
}

/** Runs one probe command; `run` outside tests, which feed systemctl and launchctl output instead. */
export type Runner = (cmd: string[]) => RunResult;

/**
 * A systemd unit's state, from `systemctl --user show --property=...`: active and sub state, result and main exit
 * status, and its main process and when that started (`ExecMainStartTimestamp`), each null when not asked or not set.
 */
export type SystemdUnit = {
    activeState: string | null;
    subState: string | null;
    result: string | null;
    execMainStatus: number | null;
    mainPid: number | null;
    startedAt: string | null;
};

export function parseSystemctlShow(text: string): SystemdUnit {
    const prop = (key: string): string | null => {
        const value = new RegExp(`^${key}=(.*)$`, "m").exec(text)?.[1]?.trim();
        return value === undefined || value === "" ? null : value;
    };
    const number = (key: string): number | null => {
        const value = prop(key);
        return value === null || !/^-?\d+$/.test(value) ? null : Number(value);
    };
    const pid = number("MainPID");
    return {
        activeState: prop("ActiveState"),
        subState: prop("SubState"),
        result: prop("Result"),
        execMainStatus: number("ExecMainStatus"),
        // systemd says MainPID=0 when the unit has no main process.
        mainPid: pid === null || pid === 0 ? null : pid,
        startedAt: prop("ExecMainStartTimestamp"),
    };
}

/** Quote one word for a systemd unit file (its own syntax: double quotes, and % and $ doubled). */
export function systemdWord(word: string): string {
    const escaped = word.replace(/%/g, "%%").replace(/\$/g, "$$$$");
    if (/^[A-Za-z0-9_./:=@+,%$-]+$/.test(escaped)) return escaped;
    return `"${escaped.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A path setting such as WorkingDirectory= or append:: taken verbatim except for % specifiers, so never quoted. */
export function systemdPath(path: string): string {
    return path.replace(/%/g, "%%");
}

/** One Environment= assignment: % specifiers doubled, quoted when needed; $ is literal there (unlike ExecStart=). */
export function systemdEnv(key: string, value: string): string {
    const assignment = `${key}=${value}`.replace(/%/g, "%%");
    if (!/[\s"'\\]/.test(assignment)) return assignment;
    return `"${assignment.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** The drop-in that carries omp's auth broker into a toli systemd unit, under `<unit>.d/`. */
const OMP_BROKER_DROP_IN = "70-omp-auth-broker.conf";

export function ompBrokerDropInPath(unit: string): string {
    return join(systemdUserDir(), `${unit}.d`, OMP_BROKER_DROP_IN);
}

/**
 * The drop-in giving a unit's headless omp (tick jobs, lead turns, the jawans they start) the auth broker this shell
 * uses: a systemd unit reads no login profile, and an environment set with `systemctl --user set-environment` is
 * gone after a reboot. Null when OMP_AUTH_BROKER_URL is unset. OMP_AUTH_BROKER_TOKEN is optional: without it omp
 * reads its own token file.
 */
function renderOmpBrokerDropIn(): string | null {
    const url = process.env.OMP_AUTH_BROKER_URL;
    if (!url) return null;
    const token = process.env.OMP_AUTH_BROKER_TOKEN;
    return [
        "# Written by bin/toli schedule install / lead install from the installing shell's OMP_AUTH_BROKER_* variables.",
        "[Service]",
        `Environment=${systemdEnv("OMP_AUTH_BROKER_URL", url)}`,
        ...(token ? [`Environment=${systemdEnv("OMP_AUTH_BROKER_TOKEN", token)}`] : []),
        "",
    ].join("\n");
}

/**
 * What install would do with the broker drop-in of `unit`, for a dry run: names the variables, never their values
 * (the token is a secret). Null when there is no broker to carry.
 */
export function ompBrokerDropInPlan(unit: string): string | null {
    if (!process.env.OMP_AUTH_BROKER_URL) return null;
    const vars = process.env.OMP_AUTH_BROKER_TOKEN ? "OMP_AUTH_BROKER_URL and _TOKEN" : "OMP_AUTH_BROKER_URL";
    return `# dry run: would write ${ompBrokerDropInPath(unit)} (mode 600) with this shell's ${vars}`;
}

/**
 * Write the broker drop-in of `unit` (mode 600: it may hold the token) before the daemon-reload, replacing an older
 * one; returns its path, or null when OMP_AUTH_BROKER_URL is unset (an existing drop-in is then left as it is).
 */
export function writeOmpBrokerDropIn(unit: string): string | null {
    const text = renderOmpBrokerDropIn();
    if (text === null) return null;
    const path = ompBrokerDropInPath(unit);
    writeTextAtomic(path, text, { mode: 0o600 });
    return path;
}

/** omp's own broker token file (`omp auth-broker token`): `auth-broker.token` in its config root, ~/.omp or PI_CONFIG_DIR. */
function ompBrokerTokenFile(): string {
    const dir = process.env.PI_CONFIG_DIR || ".omp";
    return join(isAbsolute(dir) ? dir : join(homedir(), dir), "auth-broker.token");
}

/**
 * Why a unit's headless omp cannot sign in through the broker this shell names: OMP_AUTH_BROKER_URL is set but neither
 * OMP_AUTH_BROKER_TOKEN nor omp's token file is here (a new machine whose setup did not bring the token over). Null
 * when there is no broker or a token is here. Names the file, never a token.
 */
export function ompBrokerTokenMissing(): string | null {
    if (!process.env.OMP_AUTH_BROKER_URL || process.env.OMP_AUTH_BROKER_TOKEN) return null;
    const file = ompBrokerTokenFile();
    if (existsSync(file)) return null;
    return `OMP_AUTH_BROKER_URL is set but omp has no broker token here (no OMP_AUTH_BROKER_TOKEN, no ${file}), so its headless runs fail ("no bearer token"): copy ${file} (mode 600) from a machine that uses this broker, then run this install again`;
}

/**
 * PATH without bun's `bun-node-*` temp dirs: bun prepends one (under /tmp or $TMPDIR, holding bun and node shims)
 * when `bin/toli` runs from toli's root, and a reboot deletes it, so nothing installed may point into it.
 */
function stablePath(): string {
    return (process.env.PATH ?? "")
        .split(":")
        .filter((dir) => !basename(dir).startsWith("bun-node-"))
        .join(":");
}

/**
 * The bun on the stable PATH (e.g. Homebrew's /opt/homebrew/bin/bun symlink) survives upgrades, unlike the
 * versioned Cellar path in process.execPath; fall back to the running binary when bun is not on that PATH.
 */
export function bunPath(): string {
    return Bun.which("bun", { PATH: stablePath() }) ?? process.execPath;
}

/**
 * PATH for the scheduled tick: the directories of every tool a job may call, resolved now. Jawans that the tick
 * starts from the queue inherit it, so it covers their build tools too (cargo/rustc, just, node).
 */
export function schedulePath(): string {
    const path = stablePath();
    const dirs: string[] = [dirname(bunPath())];
    for (const tool of ["omp", "git", "gh", "no-mistakes", "ssh", "cargo", "just", "node"]) {
        const found = Bun.which(tool, { PATH: path });
        if (found) dirs.push(dirname(found));
    }
    dirs.push("/usr/local/bin", "/opt/homebrew/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin");
    return [...new Set(dirs)].join(":");
}

export function readCrontab(): string[] {
    const result = run(["crontab", "-l"]);
    // `crontab -l` exits non-zero with "no crontab for <user>" when none exists yet.
    if (result.code !== 0) return [];
    return result.stdout.split("\n").filter((line) => line !== "");
}

export function writeCrontab(lines: string[]): void {
    const text = lines.length === 0 ? "" : `${lines.join("\n")}\n`;
    const result = run(["crontab", "-"], { stdin: text });
    if (result.code !== 0) throw new ToliError(`crontab - failed: ${(result.stderr || result.stdout).trim()}`);
}

export function mustRun(cmd: string[]): void {
    const result = run(cmd);
    if (result.code !== 0) throw new ToliError(`${cmd.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
}
