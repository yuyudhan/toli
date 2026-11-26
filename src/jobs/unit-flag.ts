// Whether an installed tick or lead unit runs bun with --no-env-file (src/core/bun-argv.ts). Units written by toli
// v0.7.5 or earlier lack it, so bun keeps loading toli's own `.env` (forge credentials) into the tick and everything
// the tick and the lead service start, until `bin/toli schedule install` and `bin/toli lead install` run again.
import { existsSync, readFileSync } from "node:fs";
import { NO_ENV_FILE } from "../core/bun-argv.ts";
import { shellQuote } from "../core/util.ts";
import { readCrontab, type Scheduler, systemdWord } from "./os-scheduler.ts";

/** The flag as the last word before the toli bin: its own `<string>` in a plist, else after a space. */
const FLAG_BEFORE = new RegExp(`(?:<string>|\\s)${NO_ENV_FILE}(?:</string>)?\\s*$`);

/** How `bin` appears in an installed plist, systemd unit or crontab line. */
function binWord(scheduler: Scheduler, bin: string): string {
    if (scheduler === "launchd") return `<string>${bin}</string>`;
    return ` ${scheduler === "systemd" ? systemdWord(bin) : shellQuote(bin)} `;
}

function noEnvFileWarning(what: "tick" | "lead service", reinstall: string): string {
    return `the ${what} runs bun without ${NO_ENV_FILE}, so it loads toli's own .env into everything it starts (a unit installed by toli v0.7.5 or earlier); ${reinstall} rewrites it`;
}

/** The warning for a tick unit without the flag; shared by `schedule status` and doctor. */
export const TICK_NO_ENV_FILE_WARNING = noEnvFileWarning("tick", "bin/toli schedule install");

/** The warning for a lead unit without the flag; shared by `lead status` and doctor. */
export const LEAD_NO_ENV_FILE_WARNING = noEnvFileWarning("lead service", "bin/toli lead install");

/**
 * Whether the installed unit text runs bun without --no-env-file right before this checkout's `bin`. A unit that
 * runs another checkout's bin is judged by whether it carries the flag at all. No text (not installed): false.
 */
export function unitLacksNoEnvFile(scheduler: Scheduler, text: string, bin: string): boolean {
    if (text === "") return false;
    const at = text.indexOf(binWord(scheduler, bin));
    if (at < 0) return !text.includes(NO_ENV_FILE);
    return !FLAG_BEFORE.test(text.slice(0, at));
}

/** What the platform probes read: a unit file's text ("" when absent), and the crontab's lines. */
export type UnitReaders = { file: (path: string) => string; crontab: () => string[] };

const SYSTEM_READERS: UnitReaders = {
    file: (path) => (existsSync(path) ? readFileSync(path, "utf8") : ""),
    crontab: readCrontab,
};

/**
 * Whether the installed unit (a plist or systemd unit file at `unit.file`, or the crontab lines tagged
 * `unit.cronTag`) runs bun without --no-env-file. The readers are injectable so tests can supply unit text.
 */
export function installedLacksNoEnvFile(
    scheduler: Scheduler,
    unit: { file: string; cronTag: string },
    bin: string,
    readers: UnitReaders = SYSTEM_READERS,
): boolean {
    const text =
        scheduler === "crontab"
            ? readers
                  .crontab()
                  .filter((line) => line.includes(unit.cronTag))
                  .join("\n")
            : readers.file(unit.file);
    return unitLacksNoEnvFile(scheduler, text, bin);
}
