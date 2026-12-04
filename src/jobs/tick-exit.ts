// What ends a finished `bin/toli job tick` (T1087). launchd and the systemd oneshot start no tick while one still runs,
// so a tick whose work is done but whose process something still holds (a peer connection bun never released) stops
// every later one until its deadline. The guard is an unref'd timer: it never keeps the process alive itself and
// fires only when something else does.
import { tickLog } from "./tick-log.ts";

/**
 * How long a finished tick waits for its last asynchronous work before it exits regardless: a peer probe it no
 * longer waits on settles within 5 s and then ages the peer's addresses (src/peer/client.ts postPeer).
 */
const TICK_EXIT_GRACE_MS = 10_000;

/**
 * Once the tick's work is done and logged (logs/tick.log is written synchronously): anything that still holds the
 * process TICK_EXIT_GRACE_MS later, such as a connection bun never released, does not keep the tick running. The exit
 * code already set is kept.
 */
export function exitSoonAfterTick(): void {
    setTimeout(() => {
        tickLog(`tick finished, but something still held the process ${TICK_EXIT_GRACE_MS / 1000} s later: exiting`);
        process.exit();
    }, TICK_EXIT_GRACE_MS).unref();
}
