// omp's auth broker outage (docs/sardars.md "Auth broker down"). omp can be set up to fetch its credentials from an
// auth broker; while that broker is unreachable every omp start fails at once with `Auth broker at <host:port>
// unreachable`. The three places toli starts omp on its own (the lead service's headless turns, scheduled job runs and
// `bin/toli spawn` runs) class such a failure as broker-down: not a finished run, not a crash, and no retry budget
// spent. Each one records it here (state/broker-down.json, one record per machine) and waits out the shared backoff
// before omp is started again: 30 s after the first failure, doubling with each one after, at most 10 minutes
// (src/jobs/reach.ts backoffMs). The first omp run that gets past startup clears the record. The tick posts one
// "broker down" inbox item per outage (src/fleet/broker-alert.ts).
import { rmSync } from "node:fs";
import { paths } from "../core/paths.ts";
import { now, readJson, withLock, writeJsonAtomic } from "../core/util.ts";
import { backoffMs } from "../jobs/reach.ts";

/** omp's own error when its auth broker does not answer: `Auth broker at 127.0.0.1:18765 unreachable`. */
const BROKER_UNREACHABLE = /\bAuth broker\b.*\bunreachable\b/i;

/** Only the last few lines of a failed run count: the broker error ends omp's output when it stops at startup. */
const TAIL_LINES = 5;

/** Longest error line kept in the record and quoted in logs and the alert. */
const LINE_CHARS = 240;

const LOCK = "broker-down";

/** state/broker-down.json: the outage while it lasts. Times are ISO strings. */
export type BrokerOutage = {
    /** The first failure of this outage. */
    since: string;
    /** Broker-down failures in a row. */
    failures: number;
    /** The latest failure. */
    lastAt: string;
    /** omp is not started again before this. */
    retryAt: string;
    /** omp's error line of the latest failure. */
    error: string;
    /** When the tick posted this outage's alert, or null before it did. */
    alertedAt: string | null;
};

/** omp's broker-unreachable line when a run that exited `code` stopped on it, else null. */
export function brokerDownLine(output: string, code: number | null): string | null {
    if (code === 0) return null;
    const tail = output
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .slice(-TAIL_LINES);
    const line = tail.find((entry) => BROKER_UNREACHABLE.test(entry));
    return line === undefined ? null : line.slice(0, LINE_CHARS);
}

/** The outage on record, or null when there is none. */
export function brokerOutage(): BrokerOutage | null {
    return readJson<BrokerOutage | null>(paths.brokerOutage(), null);
}

/** The outage whose backoff still lasts at `at`, or null when omp may be started. */
export function brokerWait(at: Date = now()): BrokerOutage | null {
    const outage = brokerOutage();
    return outage !== null && Date.parse(outage.retryAt) > at.getTime() ? outage : null;
}

/** Record one more broker-down failure, `line` its error, and back off; returns the outage as recorded. */
export function noteBrokerDown(line: string, at: Date = now()): BrokerOutage {
    return withLock(paths.lock(LOCK), () => {
        const previous = brokerOutage();
        const failures = (previous?.failures ?? 0) + 1;
        const outage: BrokerOutage = {
            since: previous?.since ?? at.toISOString(),
            failures,
            lastAt: at.toISOString(),
            retryAt: new Date(at.getTime() + backoffMs(failures)).toISOString(),
            error: line.slice(0, LINE_CHARS),
            alertedAt: previous?.alertedAt ?? null,
        };
        writeJsonAtomic(paths.brokerOutage(), outage);
        return outage;
    });
}

/** An omp run got past startup: the outage is over. Returns the outage it ended, or null when there was none. */
export function noteBrokerUp(): BrokerOutage | null {
    return withLock(paths.lock(LOCK), () => {
        const outage = brokerOutage();
        if (outage !== null) rmSync(paths.brokerOutage(), { force: true });
        return outage;
    });
}

/**
 * After an omp run that exited `code` with `output`: a broker-down failure is recorded (returns its outage); any other
 * ending where omp ran (it exited 0 or printed something) clears the outage (returns null).
 */
export function noteOmpRun(output: string, code: number | null, at: Date = now()): BrokerOutage | null {
    const line = brokerDownLine(output, code);
    if (line === null) {
        if (code === 0 || output.trim() !== "") noteBrokerUp();
        return null;
    }
    return noteBrokerDown(line, at);
}

/** Milliseconds from `at` until the outage's next try, never negative. */
export function brokerRetryInMs(outage: BrokerOutage, at: Date = now()): number {
    return Math.max(0, Date.parse(outage.retryAt) - at.getTime());
}

/** `auth broker unreachable 3 times in a row since <ISO> (<error>); next try in 120 s`. */
export function brokerText(outage: BrokerOutage, at: Date = now()): string {
    const times = `${outage.failures} time${outage.failures === 1 ? "" : "s"} in a row`;
    const seconds = Math.ceil(brokerRetryInMs(outage, at) / 1000);
    return `auth broker unreachable ${times} since ${outage.since} (${outage.error}); next try in ${seconds} s`;
}

/** The outage the tick has not alerted yet, marked alerted at `at`; null when there is none or it was alerted. */
export function claimBrokerAlert(at: Date = now()): BrokerOutage | null {
    return withLock(paths.lock(LOCK), () => {
        const outage = brokerOutage();
        if (outage === null || outage.alertedAt !== null) return null;
        const alerted = { ...outage, alertedAt: at.toISOString() };
        writeJsonAtomic(paths.brokerOutage(), alerted);
        return alerted;
    });
}
