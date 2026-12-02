import type { RunOptions } from "./util.ts";

/**
 * Run a program asynchronously with stdout and stderr captured into one interleaved stream (`output`), stdout alone
 * kept too (`stdout`); `onStart` gets its pid.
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
    const pump = async (stream: ReadableStream<Uint8Array>, own: string[] | null): Promise<void> => {
        const decoder = new TextDecoder();
        const keep = (text: string): void => {
            chunks.push(text);
            own?.push(text);
        };
        for await (const chunk of stream) keep(decoder.decode(chunk, { stream: true }));
        keep(decoder.decode());
    };
    await Promise.all([pump(proc.stdout, stdout), pump(proc.stderr, null)]);
    const code = await proc.exited;
    return { code, output: chunks.join(""), stdout: stdout.join("") };
}
