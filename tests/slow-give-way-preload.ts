// Preloaded into a test's toli processes (BUN_OPTIONS="--preload <this file>"): a build that gives way to a
// release-priority run (src/fleet/release-priority.ts) looks again only every SLOW_GIVE_WAY_MS, as one does on a loaded
// machine, so builds that came after it see the run end first (T2321). Only waits of a second or more slow down: the
// give-way poll's, never the heavy-build line's own half-second poll.
const giveWayDelayMs = Number(process.env.SLOW_GIVE_WAY_MS ?? "");
if (Number.isInteger(giveWayDelayMs) && giveWayDelayMs > 0) {
    const sleep = Bun.sleep;
    Bun.sleep = (ms: number | Date) => sleep(typeof ms === "number" && ms >= 1000 ? giveWayDelayMs : ms);
}
