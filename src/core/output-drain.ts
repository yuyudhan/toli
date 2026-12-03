// Reading a child program's piped output without outliving the program (runAsync, runCombined).

/**
 * After a program exits, how long its output may take to close. An ssh client that shares a connection hands its
 * stdout and stderr to the master (ControlMaster), which holds them until the remote session ends: on a stalled link
 * that can be never, even once the client was killed for its timeout. A process omp left behind does the same (T4878).
 */
const OUTPUT_GRACE_MS = 2_000;

/**
 * Read `stream` to its end, or until `stop` resolves, handing each decoded piece to `take`. A stream still open at
 * `stop` is cancelled.
 */
export async function drainUntil(
    stream: ReadableStream<Uint8Array>,
    stop: Promise<void>,
    take: (text: string) => void,
): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const stopped = stop.then(() => null);
    for (;;) {
        const next = await Promise.race([reader.read(), stopped]);
        if (next === null) {
            reader.cancel().catch(() => undefined);
            break;
        }
        if (next.done) break;
        take(decoder.decode(next.value, { stream: true }));
    }
    take(decoder.decode());
}

/**
 * Where reading a program's output stops: OUTPUT_GRACE_MS after `exited` settles. A process the program left behind
 * may hold its output open long after, or for good. `exited` passes the exit code through; `clear` cancels the grace
 * timer once the output is read.
 */
export function outputCutOff(exited: Promise<number>): {
    exited: Promise<number>;
    cutOff: Promise<void>;
    clear: () => void;
} {
    const { promise: cutOff, resolve: cut } = Promise.withResolvers<void>();
    let grace: Timer | undefined;
    const passed = exited.then((code) => {
        grace = setTimeout(cut, OUTPUT_GRACE_MS);
        return code;
    });
    return { exited: passed, cutOff, clear: () => clearTimeout(grace) };
}
