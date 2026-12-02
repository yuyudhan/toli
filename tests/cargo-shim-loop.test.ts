// toli's cargo shim (bin/shims/cargo) hands a command to the first non-shim cargo on PATH. When that "real" cargo is a
// wrapper that calls the shim again, the shim must stop with an error naming the wrapper instead of looping: T465's
// throwaway wrapper first on PATH looped shim -> build-slot -> wrapper -> shim until a 3600 s timeout, at load 511.
// Every wrapper here counts its runs and stops itself after WRAPPER_CAP, so a shim without the guard fails these
// tests within a few hops instead of starting an unbounded loop on the machine running them.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { paths } from "../src/core/paths.ts";
import { CARGO_SHIM, runs, slotBox, start } from "./build-slot-fixture.ts";
import type { Sandbox } from "./helpers.ts";

const WRAPPER_CAP = 6;

/** A folder holding an executable `cargo` script whose body is `lines`, with a log of its runs beside it. */
function cargoScript(box: Sandbox, name: string, lines: string[]): { dir: string; count: string } {
    const dir = join(box.root, name);
    mkdirSync(dir);
    const count = join(dir, "runs");
    const cap = [
        `n=0; [ -f "${count}" ] && n=$(wc -l < "${count}")`,
        `if [ "$n" -ge ${WRAPPER_CAP} ]; then echo "test wrapper: stopped a loop after ${WRAPPER_CAP} runs" >&2; exit 99; fi`,
        `echo run >> "${count}"`,
    ];
    writeFileSync(join(dir, "cargo"), ["#!/bin/sh", ...cap, ...lines, ""].join("\n"));
    chmodSync(join(dir, "cargo"), 0o755);
    return { dir, count };
}

const runsOf = (count: string): number =>
    existsSync(count) ? readFileSync(count, "utf8").trim().split("\n").length : 0;

/** The PATH of a jawan with `first` before toli's shims, then the sandbox's stub (real) cargo. */
const pathWith = (box: Sandbox, first: string[], afterShims: string[] = []): string => {
    const rest = [box.stubs, dirname(process.execPath), "/usr/bin", "/bin"];
    return [...first, paths.buildShimsDir(), ...afterShims, ...rest].join(":");
};

describe("cargo shim loop guard", () => {
    // The wrapper runs once for the jawan's own call, then once per hop back from the shim until the shim stops.
    for (const [label, argv, handoff, wrapperRuns] of [
        ["a heavy command through a wrapper that execs the shim", ["build"], "exec", 2],
        ["a light command through a wrapper that execs the shim", ["metadata"], "exec", 2],
        ["a heavy command through a wrapper that runs the shim as its child", ["build"], "", 5],
    ] as const) {
        test(`${label} fails fast naming the wrapper instead of looping`, async () => {
            const { box, log } = slotBox(1, 3);
            const wrapper = cargoScript(box, ".wrap", [`${handoff} "${CARGO_SHIM}" "$@"`.trim()]);
            const env = { STUB_LABEL: "w", CARGO: "", PATH: pathWith(box, [wrapper.dir]) };
            const result = await start(box, [join(wrapper.dir, "cargo"), ...argv], env).done;
            expect(result.stderr).not.toContain("test wrapper: stopped a loop");
            expect(result.stderr).toContain("toli: cargo shim loop");
            expect(result.stderr).toContain(join(wrapper.dir, "cargo"));
            expect(result.code).not.toBe(0);
            expect(runsOf(wrapper.count)).toBe(wrapperRuns);
            expect(runs(log)).toEqual([]);
        }, 30_000);
    }

    test("a wrapper first on PATH that drops its own folder before calling cargo still reaches the real cargo", async () => {
        const { box, log } = slotBox(1, 3);
        const rest = pathWith(box, []);
        const wrapper = cargoScript(box, ".wrap", [`PATH="${rest}" exec cargo "$@"`]);
        const env = { STUB_LABEL: "w", CARGO: "", PATH: pathWith(box, [wrapper.dir]) };
        const result = await start(box, [join(wrapper.dir, "cargo"), "build"], env).done;
        expect(result.code).toBe(0);
        expect(runsOf(wrapper.count)).toBe(1);
        expect(runs(log)).toMatchObject([{ label: "w", slot: "1", jobs: "3", args: "build" }]);
    }, 30_000);

    test("a cargo the real cargo starts (it sets CARGO) may call the shim again, as a build script does", async () => {
        const { box, log } = slotBox(1, 3);
        // A real cargo after the shim whose first run starts a nested `cargo metadata`, as a build script or test does.
        const real = cargoScript(box, ".real", [
            'if [ -z "${NESTED-}" ]; then CARGO="$0" NESTED=1 STUB_LABEL=n cargo metadata || exit $?; fi',
            `exec "${join(box.stubs, "cargo")}" "$@"`,
        ]);
        const env = { STUB_LABEL: "o", CARGO: "", PATH: pathWith(box, [], [real.dir]) };
        const result = await start(box, [CARGO_SHIM, "metadata"], env).done;
        expect(result.stderr).not.toContain("toli: cargo shim loop");
        expect(result.code).toBe(0);
        expect(runsOf(real.count)).toBe(2);
        expect(runs(log).map((run) => [run.label, run.args])).toEqual([
            ["n", "metadata"],
            ["o", "metadata"],
        ]);
    }, 30_000);
});
