// A gate run inside a held heavy-build slot that attaches to a gate still waiting in line for a slot (T2948): the gate
// runs in the attaching caller's slot instead of waiting for it, since that caller only waits on the gate. Before, the
// gate waited until the slot's command had run nothing for the idle window and then took a second slot beside it. The
// caller's slot counts only while its holder still holds it and is one of the caller's ancestors, so a marker copied
// into an unrelated caller's environment never lets a gate skip the line. And a build waiting in line names the builds
// holding the slots, so a waiter is never taken for a deadlock.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdSlot, type Run, runs, slotBox, slotHolderPid, start, toliArgs, until } from "./build-slot-fixture.ts";
import { type Sandbox, TOLI_BIN, withProject } from "./helpers.ts";

// Each test runs real detached gate runners beside real slot holders.
setDefaultTimeout(60_000);

const TOLI = `"${process.execPath}" "${TOLI_BIN}"`;
/** The gate's recipe: a heavy step through a nested `bin/toli build-slot`, as `just check` reaches `bun test`. */
const RECIPE = `${TOLI} build-slot -- cargo build`;
/** No slot is lent beside an idle one within a test's time, so only riding the caller's slot gets the gate going. */
const NO_LENDING = { TOLI_SLOT_IDLE_MS: "600000" };

function gateLogs(box: Sandbox): string {
    const dir = join(box.root, "state", "gates", "app");
    if (!existsSync(dir)) return "";
    return readdirSync(dir)
        .filter((name) => name.endsWith(".log"))
        .map((name) => readFileSync(join(dir, name), "utf8"))
        .join("");
}

describe("a gate attached to from inside a held slot", () => {
    test("runs in the attaching caller's slot instead of waiting in line behind it", async () => {
        const { box, log } = slotBox(1, 3);
        const dir = withProject(box, "app");
        const holder = await holdSlot(box, log);
        // The caller's `build-slot -- just check`: in line first, so it holds the slot when it runs the gate.
        const outer = start(
            box,
            toliArgs("build-slot", "--", "sh", "-c", `${TOLI} gate run app --recipe '${RECIPE}'`),
            {
                ...NO_LENDING,
                STUB_LABEL: "outer",
            },
            dir,
        );
        await until("the caller waiting in line", () =>
            outer.stderr.join("").includes("waiting for a heavy-build slot (1 busy)"),
        );
        // Another jawan's `just check` on the same tree started the gate, now waiting in line behind the caller.
        const first = start(
            box,
            toliArgs("gate", "run", "app", "--recipe", RECIPE),
            {
                ...NO_LENDING,
                STUB_LABEL: "g",
            },
            dir,
        );
        await until("the gate waiting in line", () =>
            gateLogs(box).includes("waiting for a heavy-build slot (1 busy)"),
        );
        writeFileSync(`${log}.done-a`, "");
        expect((await holder.done).code).toBe(0);
        await until("the gate's heavy step", () => runs(log).some((run) => run.label === "g"), 20_000);
        const [caller, starter] = await Promise.all([outer.done, first.done]);
        expect([caller.code, starter.code]).toEqual([0, 0]);
        expect(caller.stderr).not.toContain("building beside it");
        expect(runs(log).map((run) => [run.label, run.slot])).toEqual([
            ["a", "1"],
            ["g", "1"],
        ]);
        expect(gateLogs(box)).toContain("runs in heavy-build slot 1 of a caller waiting on it");
        expect(gateLogs(box)).not.toContain("building beside it");
    });

    test("a caller carrying another build's slot marker never lets the gate skip the line", async () => {
        const { box, log } = slotBox(1, 3);
        const dir = withProject(box, "app");
        const holder = await holdSlot(box, log);
        const first = start(
            box,
            toliArgs("gate", "run", "app", "--recipe", RECIPE),
            {
                ...NO_LENDING,
                STUB_LABEL: "g",
            },
            dir,
        );
        await until("the gate waiting in line", () =>
            gateLogs(box).includes("waiting for a heavy-build slot (1 busy)"),
        );
        // Slot 1's marker, copied into a caller that does not run below its holder.
        const marker = { TOLI_BUILD_SLOT: "1", TOLI_BUILD_SLOT_HOLDER: String(slotHolderPid(box, 1)) };
        const forged = start(
            box,
            toliArgs("gate", "run", "app", "--recipe", RECIPE),
            { ...NO_LENDING, ...marker },
            dir,
        );
        await until("the forged caller attached", () => readRecordCallers(box) === 2);
        // Nothing shows a gate that rightly keeps waiting: give the runner a few of its half-second polls with the
        // forged caller attached, in which a gate that took the marker would start its heavy step at once.
        await Bun.sleep(2_500);
        expect(runs(log).map((run) => run.label)).toEqual(["a"]);
        writeFileSync(`${log}.done-a`, "");
        const [held, started, joined] = await Promise.all([holder.done, first.done, forged.done]);
        expect([held.code, started.code, joined.code]).toEqual([0, 0, 0]);
        const [a, g] = runs(log);
        expect(g).toMatchObject({ label: "g", slot: "1" });
        expect((g as Run).start).toBeGreaterThanOrEqual((a as Run).end);
        expect(gateLogs(box)).not.toContain("of a caller waiting on it");
    });
});

describe("a build waiting in line", () => {
    test("names the build holding the slot it waits for", async () => {
        const { box, log } = slotBox(1, 3);
        const holder = await holdSlot(box, log);
        const pid = slotHolderPid(box, 1);
        const record = JSON.parse(readFileSync(join(box.root, "state", "build-slots", "1.lock"), "utf8")) as {
            cwd: string;
        };
        const waiter = start(box, toliArgs("build-slot", "--", "cargo", "check"), { STUB_LABEL: "b" });
        await until("the waiting line", () => waiter.stderr.join("").includes("waiting for a heavy-build slot"));
        writeFileSync(`${log}.done-a`, "");
        await Promise.all([holder.done, waiter.done]);
        expect(waiter.stderr.join("")).toContain(
            `toli: waiting for a heavy-build slot (1 busy), held by slot 1 (pid ${pid} in ${record.cwd})`,
        );
    });
});

/** How many callers the app gate's record lists. */
function readRecordCallers(box: Sandbox): number {
    const dir = join(box.root, "state", "gates", "app");
    const file = readdirSync(dir).find((name) => name.endsWith(".json"));
    if (file === undefined) return 0;
    const record = JSON.parse(readFileSync(join(dir, file), "utf8")) as { callers?: unknown[] };
    return record.callers?.length ?? 0;
}
