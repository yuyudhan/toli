// T1087: a tick whose work was done, but whose process something still held, kept systemd's oneshot activating, and
// the timer started no other tick for 10 hours. A finished tick now exits 10 s after its work, held or not; one still
// working is never cut short. The grace is a real 10 s in another process, so these wait on the real clock.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { sandbox } from "./helpers.ts";

const TICK_EXIT = join(import.meta.dir, "..", "src", "jobs", "tick-exit.ts");

/** Nothing holds the finished tick. */
const NO_HOLD = "";
/** A timer that never ends holds the finished tick. */
const TIMER_HOLD = "setInterval(() => undefined, 1_000);";

/** A bun process that sets exit code 3, ends "its tick" with exitSoonAfterTick, and is held by `hold` (script lines). */
async function finishedTick(root: string, hold: string): Promise<{ code: number | null; ms: number }> {
    const script = [
        `import { exitSoonAfterTick } from ${JSON.stringify(TICK_EXIT)};`,
        `import { connect } from "node:net";`,
        "process.exitCode = 3;",
        hold,
        "exitSoonAfterTick();",
    ].join("\n");
    const started = performance.now();
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
        env: { PATH: process.env.PATH ?? "", TOLI_ROOT: root },
        stdout: "ignore",
        stderr: "ignore",
    });
    // Far past the grace: a child still running then is held for good.
    const stop = setTimeout(() => child.kill("SIGKILL"), 30_000);
    const code = await child.exited;
    clearTimeout(stop);
    return { code: child.signalCode === null ? code : null, ms: performance.now() - started };
}

/** A peer that accepts connections and never answers or closes its side (T5170: one held a worker's tick for 13 h). */
async function silentPeer(): Promise<{ port: number; connected: Promise<void>; stop: () => void }> {
    const held: Socket[] = [];
    const { promise: connected, resolve: accepted } = Promise.withResolvers<void>();
    const server = createServer({ allowHalfOpen: true }, (socket) => {
        socket.on("error", () => undefined);
        socket.resume();
        held.push(socket);
        accepted();
    });
    const { promise: listening, resolve: listened } = Promise.withResolvers<void>();
    server.listen(0, "127.0.0.1", listened);
    await listening;
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no peer port");
    const stop = (): void => {
        for (const socket of held) socket.destroy();
        server.close();
    };
    return { port: address.port, connected, stop };
}

describe("a finished tick", () => {
    test("held by something, exits about 10 s later with its exit code, and logs why", async () => {
        const box = sandbox();
        const { code, ms } = await finishedTick(box.root, TIMER_HOLD);
        expect(code).toBe(3);
        expect(ms).toBeGreaterThanOrEqual(10_000);
        expect(ms).toBeLessThan(25_000);
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).toContain(
            "tick finished, but something still held the process 10 s later: exiting",
        );
    }, 40_000);

    test("held by a peer connection it never closed, exits about 10 s later with its exit code", async () => {
        // The connection stays open from the tick's side, as a leaked peer client's does: the peer never closes it.
        const box = sandbox();
        const peer = await silentPeer();
        try {
            const hold = `const peer = connect({ host: "127.0.0.1", port: ${peer.port} }); peer.on("data", () => undefined);`;
            const { code, ms } = await finishedTick(box.root, hold);
            await peer.connected;
            expect(code).toBe(3);
            expect(ms).toBeGreaterThanOrEqual(10_000);
            expect(ms).toBeLessThan(25_000);
            expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).toContain(
                "tick finished, but something still held the process 10 s later: exiting",
            );
        } finally {
            peer.stop();
        }
    }, 40_000);

    test("held by nothing, exits at once: the guard never holds the process itself", async () => {
        const box = sandbox();
        const { code, ms } = await finishedTick(box.root, NO_HOLD);
        expect(code).toBe(3);
        expect(ms).toBeLessThan(8_000);
    }, 40_000);

    test("still running a job past the grace, is not cut short", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["job", "add", "slow", "--cron", "* * * * *", "--prompt", "ping"], { now: "2026-03-04T10:00:30" });
        box.stub("omp", 'sleep 12\necho "stub omp output"');
        const result = box.toli(["job", "tick"], { now: "2026-03-04T10:05:00", timeoutMs: 60_000 });
        expect(result.code).toBe(0);
        const log = readFileSync(join(box.root, "logs", "tick.log"), "utf8");
        expect(log).toContain("exit 0 without job finish");
        expect(log).not.toContain("something still held the process");
    }, 70_000);
});
