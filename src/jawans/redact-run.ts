// `bun redact-run.ts <cwd> <program> [args...]` (src/jawans/attempt.ts): runs a jawan's harness with its stdout and stderr
// piped through the secret redactor (src/jawans/redact.ts) into this process's own stdout, which the supervisor made
// the run's log. The harness never writes the log itself, so a secret it prints is masked before it is on disk, and it
// still outlives a supervisor that dies (this process is its parent, not the supervisor). Its end is the harness's:
// the same exit code, or the same signal re-raised once the output is flushed. A harness that cannot be started is
// reported on stderr as `toli-redact-run: <message>` with exit 127.
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { pumpRedacted } from "./redact-pump.ts";

/** How long the pipes get to drain after the harness exits (a grandchild may still hold them open). */
const DRAIN_MS = 2_000;
/** Signals that stop the harness's group: this process waits for the harness's end and its output instead of dying. */
const GROUP_SIGNALS: readonly NodeJS.Signals[] = ["SIGTERM", "SIGHUP", "SIGINT"];

const [cwd, program, ...args] = process.argv.slice(2);
if (cwd === undefined || program === undefined) {
    process.stderr.write("toli-redact-run: usage: redact-run.ts <cwd> <program> [args...]\n");
    process.exit(2);
}

for (const signal of GROUP_SIGNALS) process.on(signal, () => undefined);

const writeLog = (bytes: Buffer): void => {
    let written = 0;
    while (written < bytes.length) written += writeSync(1, bytes, written);
};

const child = spawn(program, args, { cwd, env: process.env, stdio: ["inherit", "pipe", "pipe"] });
const { promise: failed, resolve: fail } = Promise.withResolvers<Error>();
const { promise: exited, resolve: exit } = Promise.withResolvers<{
    code: number | null;
    signal: NodeJS.Signals | null;
}>();
child.once("error", fail);
child.once("exit", (code, signal) => exit({ code, signal }));
const pumps = Promise.all([
    child.stdout ? pumpRedacted(child.stdout, writeLog) : Promise.resolve(),
    child.stderr ? pumpRedacted(child.stderr, writeLog) : Promise.resolve(),
]);

const outcome = await Promise.race([exited, failed]);
if (outcome instanceof Error) {
    await pumps;
    process.stderr.write(`toli-redact-run: ${outcome.message}\n`);
    process.exit(127);
}
const drained = setTimeout(() => {
    child.stdout?.destroy();
    child.stderr?.destroy();
}, DRAIN_MS);
await pumps;
clearTimeout(drained);
if (outcome.signal !== null) {
    for (const signal of GROUP_SIGNALS) process.removeAllListeners(signal);
    process.kill(process.pid, outcome.signal);
    // A signal that does not end this process (one it handles or ignores): end with the shell's code for it.
    await Bun.sleep(1_000);
    process.exit(128);
}
process.exit(outcome.code ?? 1);
