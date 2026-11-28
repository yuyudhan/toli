// How a jawan run's supervisor (src/jawans/supervise.ts) starts the harness past an auth broker outage, and waits
// between attempts while watching for a kill.
import { writeSync } from "node:fs";
import { warn } from "../core/util.ts";
import { brokerRetryInMs, brokerText, noteOmpRun } from "../harness/broker.ts";
import { type Attempt, runAttempt } from "./attempt.ts";
import { loadRun } from "./runs.ts";

/** How often a supervisor waiting out a limit or a broker backoff checks whether the run was killed meanwhile. */
const WAIT_POLL_MS = 5000;

/** Wait `minutes` run-minutes, returning false early when the run is killed meanwhile. */
export async function waitUnlessKilled(id: string, minutes: number, minuteMs: number): Promise<boolean> {
    const until = Date.now() + minutes * minuteMs;
    while (Date.now() < until) {
        if (loadRun(id).status === "killed") return false;
        await Bun.sleep(Math.min(WAIT_POLL_MS, minuteMs, until - Date.now()));
    }
    return loadRun(id).status !== "killed";
}

/**
 * Start the harness as attempt `attempt`, and again while it stops at startup because omp's auth broker is unreachable
 * (src/harness/broker.ts). Such an attempt is no run: it is not counted as one, ends nothing and spends no retry, and
 * the supervisor waits out the shared broker backoff before the next one, until an attempt gets past startup or the
 * run is killed. Returns the last attempt and its number.
 */
export async function attemptPastBroker(
    id: string,
    env: NodeJS.ProcessEnv,
    logFd: number,
    minuteMs: number,
    attempt: number,
): Promise<{ last: Attempt; number: number }> {
    let number = attempt;
    let last = await runAttempt(id, env, logFd, minuteMs, number);
    for (;;) {
        if (loadRun(id).status === "killed" || last.timedOut || last.stalled || last.exit.error !== null)
            return { last, number };
        const outage = noteOmpRun(last.output, last.exit.code);
        if (outage === null) return { last, number };
        const note = `${brokerText(outage)}; the harness starts again then, not counted as a run`;
        writeSync(logFd, `\n[toli] ${note}\n`);
        warn(`${id}: ${note}`);
        if (!(await waitUnlessKilled(id, brokerRetryInMs(outage) / 60_000, minuteMs))) return { last, number };
        number += 1;
        last = await runAttempt(id, env, logFd, minuteMs, number);
    }
}
