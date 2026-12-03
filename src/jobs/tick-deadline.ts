// The tick's overall deadline (docs/jobs.md): launchd and systemd start no tick while one still runs, and crontab
// ticks skip the messaging pass another holds, so one tick that never settles would hold every later tick's duties.
import { runMinuteMs } from "../jawans/runs.ts";
import { STALE_RUN_MS } from "./jobs.ts";

/**
 * The longest a tick may run, in run minutes: as long as a job run may go unreported before the ticker calls it stale
 * (STALE_RUN_MS), so it outlasts any job run the tick waits on that ends on its own deadline.
 */
export const TICK_DEADLINE_MINUTES = STALE_RUN_MS / 60_000;

/**
 * The watch over one tick: `passed` resolves TICK_DEADLINE_MINUTES run minutes (shortened in tests by
 * TOLI_RUN_MINUTE_MS) after it starts, with the step the tick was in then. The tick names each step it awaits with
 * `during`; `clear` ends the watch once the tick is done.
 */
export class TickDeadline {
    private step = "starting";
    private readonly timer: Timer;
    readonly passed: Promise<string>;

    constructor() {
        const { promise, resolve } = Promise.withResolvers<string>();
        this.passed = promise;
        this.timer = setTimeout(() => resolve(this.step), TICK_DEADLINE_MINUTES * runMinuteMs());
    }

    /** Await `work` as `step`; the step before is current again once it settles. */
    async during<T>(step: string, work: () => Promise<T>): Promise<T> {
        const before = this.step;
        this.step = step;
        try {
            return await work();
        } finally {
            this.step = before;
        }
    }

    clear(): void {
        clearTimeout(this.timer);
    }
}
