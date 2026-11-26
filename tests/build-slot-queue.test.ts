import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdSlot, type Run, runs, type Started, slotBox, start, toliArgs, until } from "./build-slot-fixture.ts";
import type { Sandbox } from "./helpers.ts";

/** Start heavy build `label` and wait until it reports waiting for the slot, so arrival order is fixed. */
async function waitInLine(box: Sandbox, label: string): Promise<Started> {
    const waiter = start(box, toliArgs("build-slot", "--", "cargo", "build"), { STUB_LABEL: label });
    await until(`${label} waiting`, () => waiter.stderr.join("").includes("waiting for a heavy-build slot"));
    return waiter;
}

describe("build slot waiters, first come first served", () => {
    test("waiters get the slot in arrival order, one after another", async () => {
        const { box, log } = slotBox(1, 3);
        const holder = await holdSlot(box, log);
        const labels = ["w1", "w2", "w3", "w4", "w5"];
        const waiters: Started[] = [];
        for (const label of labels) waiters.push(await waitInLine(box, label));
        expect(runs(log).map((run) => run.label)).toEqual(["a"]);
        writeFileSync(`${log}.done-a`, "");
        const results = await Promise.all([holder.done, ...waiters.map((waiter) => waiter.done)]);
        expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0, 0, 0]);
        const order = runs(log);
        expect(order.map((run) => run.label)).toEqual(["a", ...labels]);
        for (let i = 1; i < order.length; i++)
            expect((order[i] as Run).start).toBeGreaterThanOrEqual((order[i - 1] as Run).end);
    }, 60_000);

    test("a waiter that dies leaves the line and a killed holder's slot goes to the oldest live waiter", async () => {
        const { box, log } = slotBox(1, 3);
        const holder = await holdSlot(box, log);
        const first = await waitInLine(box, "w1");
        const dying = await waitInLine(box, "w2");
        const third = await waitInLine(box, "w3");
        const fourth = await waitInLine(box, "w4");
        const fifth = await waitInLine(box, "w5");
        dying.proc.kill("SIGKILL");
        await dying.done;
        holder.proc.kill("SIGKILL");
        const results = await Promise.all([first.done, third.done, fourth.done, fifth.done]);
        expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0]);
        expect(runs(log).map((run) => run.label)).toEqual(["a", "w1", "w3", "w4", "w5"]);
    }, 60_000);

    test("a lost ticket counter never puts a newcomer ahead of a waiter (T2276)", async () => {
        const { box, log } = slotBox(1, 3);
        const holder = await holdSlot(box, log);
        const first = await waitInLine(box, "w1");
        rmSync(join(box.root, "state", "build-slots", "queue", "next"));
        const second = await waitInLine(box, "w2");
        writeFileSync(`${log}.done-a`, "");
        const results = await Promise.all([holder.done, first.done, second.done]);
        expect(results.map((result) => result.code)).toEqual([0, 0, 0]);
        expect(runs(log).map((run) => run.label)).toEqual(["a", "w1", "w2"]);
    }, 60_000);

    // T982: a bypassing cargo's (then also a test runner's) detached holder took its ticket only once it had started,
    // so a cargo that arrived later but whose holder started sooner went first. The place is taken as the cargo asks.
    test("a holder that starts late keeps its cargo's place in line", async () => {
        const { box, log } = slotBox(1, 3);
        const queue = join(box.root, "state", "build-slots", "queue");
        const started: Started[] = [];
        // A cargo that bypassed the shim running `cargo build` while this test lives.
        const bin = join(box.root, ".cargo", "bin");
        mkdirSync(bin, { recursive: true });
        const cargo = join(bin, "cargo");
        writeFileSync(cargo, `#!/bin/sh\nwhile kill -0 ${process.pid} 2>/dev/null; do sleep 0.3; done\n`);
        chmodSync(cargo, 0o755);
        const live = (): Started => {
            const proc = start(box, ["/bin/sh", cargo, "build"]);
            started.push(proc);
            return proc;
        };
        try {
            const holder = await holdSlot(box, log);
            const [early, late] = [live(), live()];
            const slow = {
                BUN_OPTIONS: `--preload ${join(import.meta.dir, "slow-holder-preload.ts")}`,
                SLOW_HOLDER_MS: "4000",
            };
            const first = start(box, toliArgs("build-slot", "--cargo", String(early.proc.pid)), slow);
            started.push(first);
            await until("the first cargo waiting", () =>
                first.stderr.join("").includes("waiting for a heavy-build slot"),
            );
            const second = start(box, toliArgs("build-slot", "--cargo", String(late.proc.pid)));
            started.push(second);
            await until(
                "both holders in line",
                () => existsSync(queue) && readdirSync(queue).filter((name) => name.endsWith(".wait")).length === 2,
            );
            let secondDone = false;
            void second.done.then(() => {
                secondDone = true;
            });
            writeFileSync(`${log}.done-a`, "");
            expect((await holder.done).code).toBe(0);
            expect((await first.done).code).toBe(0);
            expect(secondDone).toBe(false);
            early.proc.kill("SIGKILL");
            expect((await second.done).code).toBe(0);
        } finally {
            writeFileSync(`${log}.done-a`, "");
            for (const proc of started) proc.proc.kill("SIGKILL");
        }
    }, 60_000);
});
