// Every Bun toli starts runs with --no-env-file, through bunArgv() in src/core/bun-argv.ts: a Bun started without it
// loads the `.env` in its working directory and hands it to everything it runs (toli's own forge credentials reached
// every gate recipe and jawan). So src/ names the running Bun (process.execPath) only in that helper, and the
// scheduler's bun (bunPath()) only as bunArgv's `bun` argument or for its directory.
import { eachLine, type Guard, type Violation } from "../guard-lib.ts";

const HELPER = "src/core/bun-argv.ts";

/** Files that name a Bun binary without starting it, and why. */
const STARTS_NO_BUN: Readonly<Record<string, string>> = {
    "src/setup/doctor.ts": "prints the running bun's path",
    "src/jobs/os-scheduler.ts": "defines bunPath(), which its callers pass to bunArgv",
    "src/setup/service-health.ts": "names the scheduler's bun in the Full Disk Access fix it prints",
};

const RUNNING_BUN = /\bprocess\.execPath\b/;
const SCHEDULER_BUN = /\bbunPath\(\)/;
const SCHEDULER_BUN_USE = /\bbunArgv\(|\bdirname\(bunPath\(\)\)/;

/** Each line of `text` that could start a Bun without --no-env-file. */
export function bunSpawnsWithoutFlag(path: string, text: string): Violation[] {
    if (path === HELPER || STARTS_NO_BUN[path] !== undefined) return [];
    const violations: Violation[] = [];
    eachLine(text, (line, number) => {
        if (RUNNING_BUN.test(line))
            violations.push({
                path,
                line: number,
                message: `process.execPath outside ${HELPER}: start Bun with bunArgv(), which adds --no-env-file`,
            });
        else if (SCHEDULER_BUN.test(line) && !SCHEDULER_BUN_USE.test(line))
            violations.push({
                path,
                line: number,
                message: "bunPath() not passed to bunArgv(): the scheduled Bun needs --no-env-file too",
            });
    });
    return violations;
}

export default {
    name: "bun-env-file",
    run(files) {
        return files
            .filter(({ path }) => path.startsWith("src/"))
            .flatMap(({ path, text }) => bunSpawnsWithoutFlag(path, text));
    },
} satisfies Guard;
