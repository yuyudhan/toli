import { drainUntil, outputCutOff } from "./output-drain.ts";
import type { RunOptions } from "./util.ts";

/**
 * Run a program asynchronously with stdout and stderr captured into one interleaved stream (`output`), stdout alone
 * kept too (`stdout`); `onStart` gets its pid. Like runAsync, output still open shortly after the program exits is cut
 * off: a process it left behind holding the pipes would otherwise keep this call, and the tick awaiting it, forever.
 */
export async function runCombined(
    cmd: string[],
    options: RunOptions & { onStart?: (pid: number) => void } = {},
): Promise<{ code: number; output: string; stdout: string }> {
    const program = cmd[0];
    if (program === undefined) throw new Error("runCombined: empty command");
    const resolved = program.includes("/") ? program : Bun.which(program, { PATH: process.env.PATH ?? "" });
    if (!resolved) return { code: 127, output: `${program}: command not found\n`, stdout: "" };
    const chunks: string[] = [];
    const proc = Bun.spawn([resolved, ...cmd.slice(1)], {
        cwd: options.cwd ?? process.cwd(),
        env: { ...process.env, ...options.env },
        stdin: options.stdin === undefined ? "ignore" : Buffer.from(options.stdin),
        stdout: "pipe",
        stderr: "pipe",
        ...(options.timeoutMs === undefined ? {} : { timeout: options.timeoutMs }),
    });
    options.onStart?.(proc.pid);
    const stdout: string[] = [];
    const { exited, cutOff, clear } = outputCutOff(proc.exited);
    const take =
        (own: string[] | null) =>
        (text: string): void => {
            chunks.push(text);
            own?.push(text);
        };
    try {
        const [, , code] = await Promise.all([
            drainUntil(proc.stdout, cutOff, take(stdout)),
            drainUntil(proc.stderr, cutOff, take(null)),
            exited,
        ]);
        return { code, output: chunks.join(""), stdout: stdout.join("") };
    } finally {
        clear();
    }
}
