// A wall-clock bound on a stall (a peer that accepts the connection and never answers, an ssh that hangs) in a test
// that runs real processes. The bound is on the time the stalled run takes beyond the same run without the stall,
// timed just before it, so the seconds a loaded machine adds to every bun start and every step cancel out and only the
// stall itself counts (docs/development.md "Tests on a loaded machine").

/** `stalled()`'s result, and how many ms it took beyond `prompt()`: the same work, its stall removed, run just before. */
export function stallMs<T>(prompt: () => unknown, stalled: () => T): { ms: number; result: T } {
    const promptStarted = performance.now();
    prompt();
    const promptMs = performance.now() - promptStarted;
    const started = performance.now();
    const result = stalled();
    return { ms: performance.now() - started - promptMs, result };
}
