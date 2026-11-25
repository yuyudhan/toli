// A slot is lent to the build that took a slot beside it while that slot's command ran nothing (src/fleet/lent-slots.ts),
// and only that command's later builds wait for it: the lending names the slot's holder, not just its number. Once the
// holder a build was lent beside has gone and another build took its slot number, that build's nested cargo runs at
// once. Recorded by number alone, two slots each lent "beside" the other's number made each one's nested cargo (its
// rustc wrapper's probe, a nested `build-slot`) wait for the other forever, both commands busy polling, nothing
// compiling, while one held a test database's lock the rest of the machine waited on.
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runs, type Started, slotBox, start, toliArgs, until } from "./build-slot-fixture.ts";

/** How long each step may take on a loaded machine before the test calls it missed. */
const EVENT_MS = 30_000;

/** A command that waits (idle, sleeping) until `wake` exists, then runs a heavy cargo through the shim. */
const sleepThenCargo = (wake: string): string =>
    `until [ -e "${wake}" ]; do kill -0 ${process.pid} 2>/dev/null || exit 1; sleep 0.1; done; cargo build`;

/** The record slot `slot`'s holder wrote into its lock file. */
const slotRecord = (root: string, slot: number): string => {
    const file = join(root, "state", "build-slots", `${slot}.lock`);
    return existsSync(file) ? readFileSync(file, "utf8") : "";
};

describe("lent heavy-build slots", () => {
    test(
        "a build lent beside a slot's earlier holder never waits on the build now holding that slot",
        async () => {
            const { box, log } = slotBox(1, 3);
            const table = join(box.root, ".process-table");
            const idle = { TOLI_SLOT_IDLE_MS: "300" };
            const doneA = join(box.root, ".done-a");
            const wakeH = join(box.root, ".wake-h");
            const wakeB = join(box.root, ".wake-b");
            const started: Started[] = [];
            try {
                // A holds slot 1 and runs nothing; H waits a window and takes slot 2 beside it, then sleeps itself.
                const a = start(
                    box,
                    toliArgs("build-slot", "--", "sh", "-c", `until [ -e "${doneA}" ]; do sleep 0.1; done`),
                    idle,
                );
                started.push(a);
                await until(
                    "A holding slot 1",
                    () => slotRecord(box.root, 1).includes(`"pid":${a.proc.pid},`),
                    EVENT_MS,
                );
                const h = start(box, toliArgs("build-slot", "--", "sh", "-c", sleepThenCargo(wakeH)), {
                    ...idle,
                    STUB_LABEL: "h",
                    STUB_SLEEP: "150",
                });
                started.push(h);
                await until(
                    "H building beside slot 1",
                    () => h.stderr.join("").includes("building beside it"),
                    EVENT_MS,
                );
                expect(slotRecord(box.root, 2)).toContain(`"pid":${h.proc.pid},`);
                // A ends; B takes the free slot 1, beside H's slot 2 while H still runs nothing.
                writeFileSync(doneA, "");
                expect((await a.done).code).toBe(0);
                const b = start(box, toliArgs("build-slot", "--", "sh", "-c", sleepThenCargo(wakeB)), {
                    ...idle,
                    STUB_LABEL: "b",
                    STUB_SLEEP: "150",
                });
                started.push(b);
                await until(
                    "B building beside slot 2",
                    () => b.stderr.join("").includes("building beside it"),
                    EVENT_MS,
                );
                expect(slotRecord(box.root, 1)).toContain(`"pid":${b.proc.pid},`);
                // Both commands now work (a process below each holder runs), so neither one's lending lapses as idle.
                writeFileSync(
                    table,
                    [
                        `${h.proc.pid} 1 Sl bun toli build-slot`,
                        `900001 ${h.proc.pid} R sh -c work`,
                        `${b.proc.pid} 1 Sl bun toli build-slot`,
                        `900002 ${b.proc.pid} R sh -c work`,
                        "",
                    ].join("\n"),
                );
                // B was never lent to H (H was lent A's slot 1, not B's): B's cargo runs at once.
                mkdirSync(wakeB);
                await until("B's cargo running", () => runs(log).some((run) => run.label === "b"), EVENT_MS);
                expect(b.stderr.join("")).not.toContain("lent to a build beside it");
                expect(runs(log).find((run) => run.label === "b")).toMatchObject({ slot: "1" });
                // H's slot 2 is lent to B: H's cargo waits for B's build to end.
                mkdirSync(wakeH);
                await until(
                    "H's cargo waiting for B",
                    () => h.stderr.join("").includes("lent to a build beside it"),
                    EVENT_MS,
                );
                expect(runs(log).some((run) => run.label === "h")).toBe(false);
                writeFileSync(`${log}.done-b`, "");
                writeFileSync(`${log}.done-h`, "");
                const [ranB, ranH] = await Promise.all([b.done, h.done]);
                expect([ranB.code, ranH.code]).toEqual([0, 0]);
                expect(runs(log).map((run) => run.label)).toEqual(["b", "h"]);
                expect(runs(log).find((run) => run.label === "h")).toMatchObject({ slot: "2" });
            } finally {
                for (const proc of started) proc.proc.kill("SIGKILL");
            }
        },
        4 * EVENT_MS,
    );
});
