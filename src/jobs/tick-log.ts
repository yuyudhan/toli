import { appendFileSync, mkdirSync } from "node:fs";
import { paths } from "../core/paths.ts";
import { now } from "../core/util.ts";

/** One line of logs/tick.log, stamped with the time. */
export function tickLog(line: string): void {
    mkdirSync(paths.logsDir(), { recursive: true });
    appendFileSync(paths.tickLog(), `${now().toISOString()} ${line}\n`);
}
