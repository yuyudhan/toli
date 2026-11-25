// A test runner waiting through toli's Node preload (`bin/toli build-slot --runner <pid>`, whose detached holder
// `build-slot --hold <pid>` waits in line) sat behind the slots for close to an hour while its holder kept the slot
// count it joined the line with (T2740): a raised `capacity.buildSlots` never freed it. The holder reads the cap on
// every poll and takes its turn in arrival order, ahead of every build that joined the line after it.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdSlot, runs, type Started, slotBox, start, toliArgs, until } from "./build-slot-fixture.ts";

/** A process standing in for a test runner, alive until `stop` exists or this test is gone. */
const runnerUntil = (stop: string): string[] => [
    "sh",
    "-c",
    `until [ -e ${stop} ]; do kill -0 ${process.pid} 2>/dev/null || exit 1; sleep 0.2; done`,
];

describe("a test runner's holder in the heavy-build line", () => {
    test("takes the slot a raised buildSlots frees, at once", async () => {
        const { box, log } = slotBox(1, 3);
        const stop = join(box.root, ".stop");
        const started: Started[] = [];
        try {
            started.push(await holdSlot(box, log));
            const subject = start(box, runnerUntil(stop));
            started.push(subject);
            const runner = start(box, toliArgs("build-slot", "--runner", String(subject.proc.pid)));
            started.push(runner);
            await until("the runner waiting", () => runner.stderr.join("").includes("waiting for a heavy-build slot"));
            const config = join(box.root, "config", "machine.json");
            const parsed = JSON.parse(readFileSync(config, "utf8")) as { capacity: Record<string, number> };
            writeFileSync(config, JSON.stringify({ ...parsed, capacity: { ...parsed.capacity, buildSlots: 2 } }));
            // A few polls (500 ms each) plus a holder's start-up: slot 2 while `a` still holds slot 1.
            await until("the runner holding the raised slot", () => runner.proc.exitCode !== null, 5_000);
            expect(Number.isNaN(runs(log).find((run) => run.label === "a")?.end)).toBe(true);
            expect((await runner.done).code).toBe(0);
        } finally {
            writeFileSync(stop, "");
            writeFileSync(`${log}.done-a`, "");
            for (const proc of started) proc.proc.kill("SIGKILL");
        }
    }, 60_000);

    test("is served before a build that joined the line after it", async () => {
        const { box, log } = slotBox(1, 3);
        const stop = join(box.root, ".stop");
        const started: Started[] = [];
        try {
            started.push(await holdSlot(box, log));
            const subject = start(box, runnerUntil(stop));
            started.push(subject);
            const runner = start(box, toliArgs("build-slot", "--runner", String(subject.proc.pid)));
            started.push(runner);
            await until("the runner waiting", () => runner.stderr.join("").includes("waiting for a heavy-build slot"));
            const queue = join(box.root, "state", "build-slots", "queue");
            await until("the runner's holder in line", () => readdirSync(queue).some((name) => name.endsWith(".wait")));
            const later = start(box, toliArgs("build-slot", "--", "cargo", "check"), { STUB_LABEL: "b" });
            started.push(later);
            await until("the later build waiting", () =>
                later.stderr.join("").includes("waiting for a heavy-build slot"),
            );
            writeFileSync(`${log}.done-a`, "");
            await until("the runner holding the freed slot", () => runner.proc.exitCode !== null, 10_000);
            expect((await runner.done).code).toBe(0);
            expect(runs(log).some((run) => run.label === "b")).toBe(false);
            writeFileSync(stop, "");
            expect((await later.done).code).toBe(0);
            expect(runs(log).find((run) => run.label === "b")).toMatchObject({ slot: "1", args: "check" });
        } finally {
            writeFileSync(stop, "");
            writeFileSync(`${log}.done-a`, "");
            for (const proc of started) proc.proc.kill("SIGKILL");
        }
    }, 60_000);
});
