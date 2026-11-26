// Preloaded into a test's toli processes (BUN_OPTIONS="--preload <this file>"): a detached slot holder
// (`bin/toli build-slot --hold <pid>`, src/fleet/cargo-slot.ts) starts SLOW_HOLDER_MS late, as one does on a loaded
// machine, so a later waiter's holder reaches the line first (T982).
const delayMs = Number(process.env.SLOW_HOLDER_MS ?? "");
if (Number.isInteger(delayMs) && delayMs > 0 && process.argv.includes("--hold"))
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
