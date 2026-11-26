// T2259: native subagents ran test suites in bulk (13 vitest processes on one 12-core builder) beside the heavy-build
// slots, which only cargo went through. A Node test runner (Vitest, Jest) now takes a slot through toli's Node
// preload, which a lead session's native subagents inherit. `bun test` never queues for one (T3216).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureNodePreloadStub, nodePreloadOptions } from "../src/jawans/env.ts";
import { holdSlot, runs, type Started, slotBox, start, until } from "./build-slot-fixture.ts";
import { tempDir } from "./helpers.ts";

const NODE = Bun.which("node") ?? "node";
// NODE_OPTIONS names the stable stub, which loads this checkout's preload: written into a temp home, never the host's.
process.env.TOLI_PRELOAD_HOME = tempDir("preload-home");
ensureNodePreloadStub();

/** A fake test runner at `node_modules/<path>` under `dir`, appending `<label> <TOLI_BUILD_SLOT or none>` to `log`. */
function fakeRunner(dir: string, path: string, label: string, log: string): string {
    const script = join(dir, "node_modules", path);
    mkdirSync(join(script, ".."), { recursive: true });
    writeFileSync(
        script,
        `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(log)}, "${label} " + (process.env.TOLI_BUILD_SLOT || "none") + "\\n");\n`,
    );
    return script;
}

const lines = (log: string): string[] => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

describe("a Node test runner takes a heavy-build slot through toli's Node preload", () => {
    test("Vitest waits for the busy slot, then runs in it; its watch mode and other Node scripts run at once", async () => {
        const { box, log } = slotBox(1, 3);
        const ran = join(box.root, ".runner-runs");
        const vitest = fakeRunner(box.root, "vitest/vitest.mjs", "vitest", ran);
        const watch = fakeRunner(box.root, ".bin/vitest", "watch", ran);
        const other = fakeRunner(box.root, "tsx/cli.js", "other", ran);
        const env = { NODE_OPTIONS: nodePreloadOptions({}) };
        const holder = await holdSlot(box, log);
        const runner = start(box, [NODE, vitest, "run"], env);
        await until("the runner waiting", () => runner.stderr.join("").includes("waiting for a heavy-build slot"));
        expect(await start(box, [NODE, watch, "watch"], env).done).toMatchObject({ code: 0 });
        expect(await start(box, [NODE, other, "run"], env).done).toMatchObject({ code: 0 });
        expect(lines(ran)).toEqual(["watch none", "other none"]);
        writeFileSync(`${log}.done-a`, "");
        const [held, tested] = await Promise.all([holder.done, runner.done]);
        expect([held.code, tested.code]).toEqual([0, 0]);
        expect(lines(ran)).toEqual(["watch none", "other none", "vitest 1"]);
        // Its holder frees the slot once the runner exits.
        const slots = join(box.root, "state", "build-slots");
        await until("the runner's slot freed", () => !readdirSync(slots).some((name) => name.endsWith(".held")));
    }, 60_000);

    test("Jest takes a slot; Jest's --watch does not", async () => {
        const { box } = slotBox(1, 3);
        const ran = join(box.root, ".runner-runs");
        const env = { NODE_OPTIONS: nodePreloadOptions({}) };
        const jest = fakeRunner(box.root, "jest/bin/jest.js", "jest", ran);
        expect(await start(box, [NODE, jest, "--ci"], env).done).toMatchObject({ code: 0 });
        expect(await start(box, [NODE, jest, "--watch"], env).done).toMatchObject({ code: 0 });
        expect(lines(ran)).toEqual(["jest 1", "jest none"]);
    }, 60_000);

    // A Node script of its own that starts Vitest or Jest through their APIs ran beside the busy slots, since
    // only a runner's CLI as the entry script took one. Loading the runner's API now takes a slot first.
    test("a script that starts Vitest or Jest through their APIs waits for the busy slot and runs in it", async () => {
        const { box, log } = slotBox(1, 3);
        const ran = join(box.root, ".runner-runs");
        const env = { NODE_OPTIONS: nodePreloadOptions({}) };
        const vitestApi = join(box.root, "node_modules", "vitest");
        mkdirSync(vitestApi, { recursive: true });
        writeFileSync(
            join(vitestApi, "package.json"),
            JSON.stringify({ name: "vitest", exports: { "./node": "./node.mjs" } }),
        );
        writeFileSync(join(vitestApi, "node.mjs"), "export const startVitest = () => {};\n");
        fakeRunner(box.root, "jest/index.js", "jest-api", join(box.root, ".unused"));
        const record = (label: string): string =>
            `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(ran)}, "${label} " + (process.env.TOLI_BUILD_SLOT || "none") + "\\n");\n`;
        const viaVitest = join(box.root, "run-vitest.mjs");
        writeFileSync(viaVitest, `import "vitest/node";\n${record("vitest-api")}`);
        const viaJest = join(box.root, "run-jest.cjs");
        writeFileSync(viaJest, `require("jest");\n${record("jest-api")}`);
        const holder = await holdSlot(box, log);
        const scripts = [start(box, [NODE, viaVitest], env), start(box, [NODE, viaJest], env)];
        await until("both scripts waiting", () =>
            scripts.every((script) => script.stderr.join("").includes("waiting for a heavy-build slot")),
        );
        expect(lines(ran)).toEqual([]);
        writeFileSync(`${log}.done-a`, "");
        const done = await Promise.all([holder.done, ...scripts.map((script) => script.done)]);
        expect(done.map((result) => result.code)).toEqual([0, 0, 0]);
        expect(lines(ran).sort()).toEqual(["jest-api 1", "vitest-api 1"]);
    }, 60_000);

    // T2635: an e2e run against a stack already up sat 2h+ waiting for a heavy-build slot behind other projects'
    // cargo builds. `playwright test` drives browsers at a running stack and compiles nothing, so it never queues as
    // heavy; a stack build its config starts (a cargo through the shim) still takes a slot of its own.
    test("`playwright test` runs at once while every slot is busy", async () => {
        const { box, log } = slotBox(1, 3);
        const ran = join(box.root, ".runner-runs");
        const env = { NODE_OPTIONS: nodePreloadOptions({}) };
        const playwright = fakeRunner(box.root, "@playwright/test/cli.js", "playwright", ran);
        const bin = fakeRunner(box.root, ".bin/playwright", "playwright-bin", ran);
        const holder = await holdSlot(box, log);
        try {
            const e2e = start(box, [NODE, playwright, "test"], env);
            const viaBin = start(box, [NODE, bin, "test", "--project=chromium"], env);
            await until("the e2e runs finishing while the slot is held", () => lines(ran).length === 2);
            const [tested, testedViaBin] = await Promise.all([e2e.done, viaBin.done]);
            expect([tested.code, testedViaBin.code]).toEqual([0, 0]);
            expect(tested.stderr + testedViaBin.stderr).not.toContain("waiting for a heavy-build slot");
            expect(lines(ran).sort()).toEqual(["playwright none", "playwright-bin none"]);
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        expect((await holder.done).code).toBe(0);
    }, 60_000);

    // T982: a one-file Vitest run sat at 0 CPU for hours behind two heavy builds, holding nothing but its place in line.
    // A run naming a few test files is light: it runs at once; a run of more files, or of a whole folder, still waits.
    test("a run naming a few test files runs at once while every slot is busy; a larger one waits", async () => {
        const { box, log } = slotBox(1, 3);
        const ran = join(box.root, ".runner-runs");
        const env = { NODE_OPTIONS: nodePreloadOptions({}) };
        const vitest = fakeRunner(box.root, "vitest/vitest.mjs", "vitest", ran);
        const jest = fakeRunner(box.root, "jest/bin/jest.js", "jest", ran);
        const holder = await holdSlot(box, log);
        const waiters: Started[] = [];
        try {
            const one = start(box, [NODE, vitest, "run", "src/pages/app/admin-members.test.tsx"], env);
            const two = start(box, [NODE, jest, "--ci", "src/a.test.ts", "src/b.spec.js"], env);
            const [first, second] = await Promise.all([one.done, two.done]);
            expect([first.code, second.code]).toEqual([0, 0]);
            expect(first.stderr + second.stderr).not.toContain("waiting for a heavy-build slot");
            expect(lines(ran).sort()).toEqual(["jest none", "vitest none"]);
            const files = ["a", "b", "c", "d"].map((name) => `src/${name}.test.ts`);
            for (const argv of [
                ["run", ...files],
                ["run", "src/pages"],
            ]) {
                const waiter = start(box, [NODE, vitest, ...argv], env);
                waiters.push(waiter);
                await until(`\`vitest ${argv.join(" ")}\` waiting`, () =>
                    waiter.stderr.join("").includes("waiting for a heavy-build slot"),
                );
            }
            writeFileSync(`${log}.done-a`, "");
            const results = await Promise.all([holder.done, ...waiters.map((waiter) => waiter.done)]);
            expect(results.map((result) => result.code)).toEqual([0, 0, 0]);
            expect(lines(ran).slice(2)).toEqual(["vitest 1", "vitest 1"]);
        } finally {
            writeFileSync(`${log}.done-a`, "");
            for (const waiter of waiters) waiter.proc.kill("SIGKILL");
        }
    }, 60_000);
});

// T3216: `bun test` went through toli's bun shim into `bin/toli build-slot` and queued behind other projects' cargo
// builds, though only cargo/Rust builds take the heavy-build slot (data/preferences.md, 2026-11-26). Every bun command
// on a lead's PATH now reaches the real bun at once.
describe("bun runs at once beside the heavy-build slots", () => {
    test("with every slot busy, `bun test` and every other bun command run straight away outside any slot", async () => {
        const { box, log } = slotBox(1, 3);
        const ran = join(box.root, ".bun-runs");
        // The real bun, after toli's shims folder on PATH: it logs `bun test` and `bun run` with the slot they run in,
        // and runs everything else (the stub cargo's `bun -e`) with this test's bun.
        box.stub(
            "bun",
            [
                `case $1 in test | run) echo "$* \${TOLI_BUILD_SLOT:-none}" >> "${ran}" ;;`,
                `*) exec "${process.execPath}" "$@" ;; esac`,
            ].join("\n"),
        );
        const holder = await holdSlot(box, log);
        try {
            const results = await Promise.all(
                ["test a.test.ts", "test", "run check"].map(
                    (args) => start(box, ["/bin/sh", "-c", `bun ${args}`]).done,
                ),
            );
            expect(results.map((result) => result.code)).toEqual([0, 0, 0]);
            expect(results.map((result) => result.stderr).join("")).not.toContain("waiting for a heavy-build slot");
            expect(lines(ran).sort()).toEqual(["run check none", "test a.test.ts none", "test none"]);
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        expect((await holder.done).code).toBe(0);
        expect(runs(log).map((run) => run.label)).toEqual(["a"]);
    }, 60_000);
});
