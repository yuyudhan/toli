// `bin/toli schedule`: the per-minute tick (`bin/toli job tick`) in this machine's OS scheduler (os-scheduler.ts).
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Args } from "../core/args.ts";
import { bunArgv, NO_ENV_FILE } from "../core/bun-argv.ts";
import { paths } from "../core/paths.ts";
import { out, printJson, run, shellQuote, ToliError, warn, writeTextAtomic } from "../core/util.ts";
import {
    launchctlLoaded,
    launchdDetail,
    launchdLoadPlan,
    launchdPlistPath,
    launchdRemovalPlan,
    loadLaunchdJob,
    unloadLaunchdJob,
} from "./launchd.ts";
import { renderLaunchdPlist } from "./launchd-plist.ts";
import {
    bunPath,
    dryRun,
    mustRun,
    ompBrokerDropInPath,
    ompBrokerDropInPlan,
    ompBrokerTokenMissing,
    osScheduler,
    readCrontab,
    type Scheduler,
    schedulePath,
    systemctl,
    systemdEnv,
    systemdPath,
    systemdUserDir,
    systemdWord,
    writeCrontab,
    writeOmpBrokerDropIn,
} from "./os-scheduler.ts";
import { TICK_DEADLINE_MINUTES } from "./tick-deadline.ts";
import { runningTick, runningTickText, TICK_UNIT } from "./tick-unit.ts";
import { TICK_NO_ENV_FILE_WARNING, unitLacksNoEnvFile } from "./unit-flag.ts";

export const LABEL = "com.toli.tick";
export const CRON_TAG = "# toli tick";
/** How long past the tick's own deadline systemd waits before it stops the tick: time to stop its job runs and log. */
const TICK_UNIT_MARGIN_MINUTES = 5;

export function tickUnitFiles(): { service: string; timer: string } {
    const base = join(systemdUserDir(), TICK_UNIT);
    return { service: `${base}.service`, timer: `${base}.timer` };
}

export function renderPlist(): string {
    return renderLaunchdPlist({
        label: LABEL,
        program: bunArgv([paths.toliBin(), "job", "tick"], bunPath()),
        workingDirectory: paths.root(),
        env: { PATH: schedulePath() },
        startInterval: 60,
        runAtLoad: true,
        stdoutPath: join(paths.logsDir(), "launchd.out.log"),
        stderrPath: join(paths.logsDir(), "launchd.err.log"),
    });
}

export function cronLine(): string {
    const root = paths.root();
    const command = [
        `cd ${shellQuote(root)}`,
        `PATH=${shellQuote(schedulePath())} ${bunArgv([paths.toliBin()], bunPath()).map(shellQuote).join(" ")} job tick >> ${shellQuote(join(paths.logsDir(), "cron.log"))} 2>&1`,
    ].join(" && ");
    return `* * * * * ${command} ${CRON_TAG}`;
}

/**
 * The tick as systemd user units: a oneshot service and a timer that starts it a second after load, then every 60s.
 * `KillMode=process`: when `job tick` exits, systemd ends only it. The default (`control-group`) would also kill what
 * the tick starts in the background and does not wait on (the disk keeper, the update check, `fleet check --wake`),
 * since they stay in the unit's cgroup, so they would die milliseconds after they start.
 * `TimeoutStartSec`: a oneshot's default is infinity, and the timer starts no tick while one is still activating (T4878).
 * The tick ends itself at its own deadline (src/jobs/tick-deadline.ts); systemd stops it TICK_UNIT_MARGIN_MINUTES
 * later, for a tick hung where its own deadline cannot fire.
 */
export function renderTickSystemd(): { service: string; timer: string } {
    const log = systemdPath(join(paths.logsDir(), "systemd.log"));
    const service = [
        "[Unit]",
        "Description=toli tick (bin/toli job tick)",
        "",
        "[Service]",
        "Type=oneshot",
        "KillMode=process",
        `TimeoutStartSec=${TICK_DEADLINE_MINUTES + TICK_UNIT_MARGIN_MINUTES}min`,
        `WorkingDirectory=${systemdPath(paths.root())}`,
        `Environment=${systemdEnv("PATH", schedulePath())}`,
        `ExecStart=${bunArgv([paths.toliBin(), "job", "tick"], bunPath()).map(systemdWord).join(" ")}`,
        `StandardOutput=append:${log}`,
        `StandardError=append:${log}`,
        "",
    ].join("\n");
    const timer = [
        "[Unit]",
        "Description=Run the toli tick every minute",
        "",
        "[Timer]",
        "OnActiveSec=1s",
        "OnUnitActiveSec=60s",
        "AccuracySec=1s",
        `Unit=${TICK_UNIT}.service`,
        "",
        "[Install]",
        "WantedBy=timers.target",
        "",
    ].join("\n");
    return { service, timer };
}

/**
 * Drop a `# toli tick` crontab line once launchd or systemd runs the tick: a machine first set up on crontab (v0.1.0
 * on Linux) would otherwise tick twice a minute. Prints what it removed; dry run only says what it would remove.
 */
function dropCronTick(): void {
    const lines = readCrontab();
    const kept = lines.filter((entry) => !entry.includes(CRON_TAG));
    if (kept.length === lines.length) return;
    if (dryRun()) {
        out("# dry run: would remove the toli tick line from the crontab");
        return;
    }
    writeCrontab(kept);
    out("removed the leftover toli tick line from the crontab");
}

function install(): void {
    mkdirSync(paths.logsDir(), { recursive: true });
    const scheduler = osScheduler();
    if (scheduler === "launchd") {
        const plist = renderPlist();
        const target = launchdPlistPath(LABEL);
        if (dryRun()) {
            out(`# dry run: would write ${target}`);
            out(plist);
            for (const line of launchdLoadPlan(LABEL)) out(line);
            return;
        }
        loadLaunchdJob(LABEL, plist);
        out(`installed and loaded ${target}: bin/toli job tick runs every minute`);
        dropCronTick();
        return;
    }
    if (scheduler === "systemd") {
        const units = renderTickSystemd();
        const files = tickUnitFiles();
        const timer = `${TICK_UNIT}.timer`;
        const service = `${TICK_UNIT}.service`;
        if (dryRun()) {
            out(`# dry run: would write ${files.service}`);
            out(units.service);
            out(`# dry run: would write ${files.timer}`);
            out(units.timer);
            const broker = ompBrokerDropInPlan(service);
            if (broker) out(broker);
            out(
                `# would run: systemctl --user daemon-reload && systemctl --user enable ${timer} && systemctl --user restart ${timer}`,
            );
            return;
        }
        writeTextAtomic(files.service, units.service);
        writeTextAtomic(files.timer, units.timer);
        const broker = writeOmpBrokerDropIn(service);
        mustRun(systemctl("daemon-reload"));
        mustRun(systemctl("enable", timer));
        mustRun(systemctl("restart", timer));
        out(`installed and started ${files.timer}: bin/toli job tick runs every minute`);
        if (broker) out(`wrote ${broker}: the tick's omp uses this shell's OMP_AUTH_BROKER_URL`);
        const tokenMissing = ompBrokerTokenMissing();
        if (tokenMissing) warn(tokenMissing);
        // Restarting the timer leaves a tick still running in the service alone, hung or not: say so, and how to end it.
        const running = runningTick();
        if (running !== null) warn(runningTickText(running));
        dropCronTick();
        return;
    }
    const line = cronLine();
    const lines = [...readCrontab().filter((entry) => !entry.includes(CRON_TAG)), line];
    if (dryRun()) {
        out("# dry run: would install crontab:");
        out(lines.join("\n"));
        return;
    }
    writeCrontab(lines);
    out(`installed crontab line: ${line}`);
}

function uninstall(): void {
    const scheduler = osScheduler();
    if (scheduler === "launchd") {
        const target = launchdPlistPath(LABEL);
        if (dryRun()) {
            out(launchdRemovalPlan(LABEL));
            return;
        }
        unloadLaunchdJob(LABEL);
        out(`uninstalled ${target}`);
        return;
    }
    if (scheduler === "systemd") {
        const files = tickUnitFiles();
        if (dryRun()) {
            out(`# dry run: would run systemctl --user disable --now ${TICK_UNIT}.timer and remove ${files.timer}`);
            return;
        }
        if (!existsSync(files.timer) && !existsSync(files.service)) {
            out("no toli tick units installed");
            dropCronTick();
            return;
        }
        // A timer systemd no longer knows is not an error here; the files go either way.
        run(systemctl("disable", "--now", `${TICK_UNIT}.timer`));
        rmSync(files.timer, { force: true });
        rmSync(files.service, { force: true });
        rmSync(ompBrokerDropInPath(`${TICK_UNIT}.service`), { force: true });
        mustRun(systemctl("daemon-reload"));
        out(`uninstalled ${files.timer}`);
        dropCronTick();
        return;
    }
    const lines = readCrontab();
    const kept = lines.filter((entry) => !entry.includes(CRON_TAG));
    if (dryRun()) {
        out("# dry run: would install crontab:");
        out(kept.join("\n"));
        return;
    }
    if (kept.length !== lines.length) writeCrontab(kept);
    out(kept.length !== lines.length ? "removed toli crontab line" : "no toli crontab line installed");
}

export type ScheduleStatus = {
    scheduler: Scheduler;
    installed: boolean;
    loaded: boolean;
    detail: string;
    /** The `bin/toli` an installed tick runs when that is another toli checkout; null when it runs this one. */
    otherBin: string | null;
    /** The absolute bun this checkout's installed tick runs when that file is gone (a cleared temp dir); else null. */
    missingBun: string | null;
    /** The installed tick runs bun without --no-env-file (a unit written by toli v0.7.5 or earlier). */
    lacksNoEnvFile: boolean;
    /** launchd or systemd runs the tick and the crontab still holds a toli tick line: two ticks a minute. */
    cronLeftover: boolean;
};

/**
 * The one per-machine tick is shared by every clone (same label/tag/unit): which `bin/toli` does it run, if not
 * ours? `ours` is how this checkout's `bin/toli` appears in the installed plist, crontab line or unit.
 */
function otherTickBin(installedText: string, ours: string): string | null {
    if (installedText.includes(ours)) return null;
    return /[^\s<>'"]*\/bin\/toli(?=[\s<'"])/.exec(installedText)?.[0] ?? "another toli checkout";
}

/** Bun's --no-env-file between the bun and `ours` (in a plist, its own `<string>`), where the installed tick has it. */
const BUN_FLAG_BEFORE = new RegExp(`(?:<string>|\\s)${NO_ENV_FILE}(?:</string>)?\\s*$`);

/**
 * The bun an installed tick runs `ours` with, when it is an absolute path that no longer exists: the word right
 * before `ours` and its --no-env-file, if any, captured by `lastWord` (group 1, else group 2, so quoted and bare forms
 * both work) and decoded.
 */
function missingTickBun(
    installedText: string,
    ours: string,
    lastWord: RegExp,
    decode: (word: string) => string,
): string | null {
    const at = installedText.indexOf(ours);
    if (at < 0) return null;
    const match = lastWord.exec(installedText.slice(0, at).replace(BUN_FLAG_BEFORE, ""));
    const word = match?.[1] ?? match?.[2];
    if (word === undefined) return null;
    const bun = decode(word);
    return isAbsolute(bun) && !existsSync(bun) ? bun : null;
}

export function scheduleStatus(): ScheduleStatus {
    const scheduler = osScheduler();
    const bin = paths.toliBin();
    const cronLines = readCrontab().filter((entry) => entry.includes(CRON_TAG));
    const cronLeftover = scheduler !== "crontab" && cronLines.length > 0;
    if (scheduler === "launchd") {
        const target = launchdPlistPath(LABEL);
        const installed = existsSync(target);
        const loaded = launchctlLoaded(LABEL);
        const text = installed ? readFileSync(target, "utf8") : "";
        const ours = `<string>${bin}</string>`;
        const unxml = (word: string): string =>
            word
                .replace(/&lt;/g, "<")
                .replace(/&gt;/g, ">")
                .replace(/&quot;/g, '"')
                .replace(/&amp;/g, "&");
        return {
            scheduler,
            installed,
            loaded,
            detail: launchdDetail(LABEL),
            otherBin: installed ? otherTickBin(text, ours) : null,
            missingBun: missingTickBun(text, ours, /<string>([^<]*)<\/string>\s*$/, unxml),
            lacksNoEnvFile: unitLacksNoEnvFile("launchd", text, bin),
            cronLeftover,
        };
    }
    if (scheduler === "systemd") {
        const files = tickUnitFiles();
        const installed = existsSync(files.service) && existsSync(files.timer);
        const loaded = run(systemctl("is-active", `${TICK_UNIT}.timer`)).stdout.trim() === "active";
        const text = installed ? readFileSync(files.service, "utf8") : "";
        const ours = ` ${systemdWord(bin)} `;
        const unsystemd = (word: string): string =>
            word.replace(/\\(.)/g, "$1").replace(/%%/g, "%").replace(/\$\$/g, "$");
        return {
            scheduler,
            installed,
            loaded,
            detail: files.timer,
            otherBin: installed ? otherTickBin(text, ours) : null,
            missingBun: missingTickBun(text, ours, /ExecStart=(?:"((?:[^"\\]|\\.)*)"|(\S+))$/, unsystemd),
            lacksNoEnvFile: unitLacksNoEnvFile("systemd", text, bin),
            cronLeftover,
        };
    }
    const installed = cronLines.length > 0;
    const text = cronLines.join("\n");
    const ours = ` ${shellQuote(bin)} `;
    return {
        scheduler,
        installed,
        loaded: installed,
        detail: installed ? "crontab line present" : "no crontab line",
        otherBin: installed ? otherTickBin(text, ours) : null,
        missingBun: missingTickBun(text, ours, / (?:'([^']*)'|(\S+))$/, (word) => word),
        lacksNoEnvFile: unitLacksNoEnvFile("crontab", text, bin),
        cronLeftover,
    };
}

/** The warning for a tick whose bun is gone; shared by `schedule status`, doctor and the setup checklist. */
export function missingBunWarning(bun: string): string {
    return `the tick runs ${bun}, which no longer exists (a cleared temp dir?); bin/toli schedule install rewrites it`;
}

/** The warning for a leftover crontab tick; shared by `schedule status`, doctor and the setup checklist. */
export const CRON_LEFTOVER_WARNING =
    "crontab still holds a toli tick line besides this tick (a leftover crontab tick line: two ticks a minute); bin/toli schedule install removes it";

export function scheduleCommand(argv: string[]): void {
    const [sub, ...rest] = argv;
    const args = new Args(rest, { booleans: ["json"] });
    args.maxPositional(0);
    switch (sub) {
        case "install":
            install();
            break;
        case "uninstall":
            uninstall();
            break;
        case "status": {
            const status = scheduleStatus();
            if (args.bool("json")) printJson(status);
            else {
                out(
                    `${status.scheduler}: ${status.installed ? "installed" : "not installed"}, ${status.loaded ? "loaded" : "not loaded"} (${status.detail})`,
                );
                if (status.otherBin !== null)
                    out(
                        `warn: the tick runs ${status.otherBin}, not this checkout (bin/toli schedule install moves it here)`,
                    );
                if (status.missingBun !== null) out(`warn: ${missingBunWarning(status.missingBun)}`);
                if (status.lacksNoEnvFile) out(`warn: ${TICK_NO_ENV_FILE_WARNING}`);
                if (status.cronLeftover) out(`warn: ${CRON_LEFTOVER_WARNING}`);
            }
            break;
        }
        default:
            throw new ToliError("usage: toli schedule install|uninstall|status");
    }
}
