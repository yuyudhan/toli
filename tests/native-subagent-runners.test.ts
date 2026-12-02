// T2259: native subagents ran test suites in bulk (13 vitest processes on one 12-core builder) beside the heavy-build
// slots, which only cargo went through. A Node test runner (Vitest, Jest) then took a slot through toli's Node
// preload, which a lead session's native subagents inherit; since T3257 it never does, as only cargo/Rust builds take
// one. `bun test` never queues for one (T3216).
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureNodePreloadStub, nodePreloadOptions } from "../src/jawans/env.ts";
import { holdSlot, runs, slotBox, start, until } from "./build-slot-fixture.ts";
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

describe("Node test runners under toli's Node preload and the heavy-build slots", () => {
    // T3257: the user's rule (2026-11-26) is that only cargo/Rust builds take a heavy-build slot. toli's Node preload
    // made Vitest and Jest runs (and the tsc a check runs beside them) queue behind other projects' cargo builds; a
    // verifier on a Linux worker had to clear NODE_OPTIONS to get past it. Every Node runner now runs at once.
    test("Vitest and Jest, from their CLIs or their APIs, run at once outside any slot while every slot is busy", async () => {
        const { box, log } = slotBox(1, 3);
        const ran = join(box.root, ".runner-runs");
        const env = { NODE_OPTIONS: nodePreloadOptions({}) };
        const vitest = fakeRunner(box.root, "vitest/vitest.mjs", "vitest", ran);
        const vitestBin = fakeRunner(box.root, ".bin/vitest", "vitest-bin", ran);
        const jest = fakeRunner(box.root, "jest/bin/jest.js", "jest", ran);
        const tsc = fakeRunner(box.root, "typescript/bin/tsc", "tsc", ran);
        const vitestApi = join(box.root, "node_modules", "vitest");
        writeFileSync(
            join(vitestApi, "package.json"),
            JSON.stringify({ name: "vitest", exports: { "./node": "./node.mjs" } }),
        );
        writeFileSync(join(vitestApi, "node.mjs"), "export const startVitest = () => {};\n");
        fakeRunner(box.root, "jest/index.js", "jest-index", join(box.root, ".unused"));
        const record = (label: string): string =>
            `process.getBuiltinModule("node:fs").appendFileSync(${JSON.stringify(ran)}, "${label} " + (process.env.TOLI_BUILD_SLOT || "none") + "\\n");\n`;
        const viaVitest = join(box.root, "run-vitest.mjs");
        writeFileSync(viaVitest, `import "vitest/node";\n${record("vitest-api")}`);
        const viaJest = join(box.root, "run-jest.cjs");
        writeFileSync(viaJest, `require("jest");\n${record("jest-api")}`);
        const holder = await holdSlot(box, log);
        try {
            const results = await Promise.all(
                [
                    [vitest, "run"],
                    [vitestBin, "run", "src"],
                    [jest, "--ci"],
                    [tsc, "--noEmit"],
                    [viaVitest],
                    [viaJest],
                ].map((argv) => start(box, [NODE, ...argv], env).done),
            );
            expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0, 0, 0]);
            expect(results.map((result) => result.stderr).join("")).not.toContain("waiting for a heavy-build slot");
            expect(lines(ran).sort()).toEqual([
                "jest none",
                "jest-api none",
                "tsc none",
                "vitest none",
                "vitest-api none",
                "vitest-bin none",
            ]);
            // No holder was started for any of them.
            const slots = join(box.root, "state", "build-slots");
            expect(readdirSync(slots).filter((name) => /^cargo-\d+\.(held|claim)$/.test(name))).toEqual([]);
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        expect((await holder.done).code).toBe(0);
        expect(runs(log).map((run) => run.label)).toEqual(["a"]);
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
    // A run naming a few test files ran at once; since T3257 a run of more files, or of a whole folder, does too.
    test("a run naming a few test files, more files or a folder runs at once while every slot is busy", async () => {
        const { box, log } = slotBox(1, 3);
        const ran = join(box.root, ".runner-runs");
        const env = { NODE_OPTIONS: nodePreloadOptions({}) };
        const vitest = fakeRunner(box.root, "vitest/vitest.mjs", "vitest", ran);
        const jest = fakeRunner(box.root, "jest/bin/jest.js", "jest", ran);
        const holder = await holdSlot(box, log);
        try {
            const files = ["a", "b", "c", "d"].map((name) => `src/${name}.test.ts`);
            const results = await Promise.all(
                [
                    [vitest, "run", "src/pages/app/admin-members.test.tsx"],
                    [jest, "--ci", "src/a.test.ts", "src/b.spec.js"],
                    [vitest, "run", ...files],
                    [vitest, "run", "src/pages"],
                ].map((argv) => start(box, [NODE, ...argv], env).done),
            );
            expect(results.map((result) => result.code)).toEqual([0, 0, 0, 0]);
            expect(results.map((result) => result.stderr).join("")).not.toContain("waiting for a heavy-build slot");
            expect(lines(ran).sort()).toEqual(["jest none", "vitest none", "vitest none", "vitest none"]);
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        expect((await holder.done).code).toBe(0);
    }, 60_000);

    // T558: NODE_OPTIONS loads the preload into the worker Node starts for `module.register` hooks too (Tailwind's
    // @tailwindcss/node registers one). On Node 22 the preload's runner-API hook there failed every import with
    // ERR_METHOD_NOT_IMPLEMENTED resolveSync, so `vite build` died before reading its config.
    test("a script that registers an off-thread module hook still imports with the preload loaded", async () => {
        const dir = tempDir("preload-register");
        writeFileSync(
            join(dir, "loader.mjs"),
            "export const resolve = (specifier, context, next) => next(specifier, context);\n",
        );
        const script = join(dir, "main.cjs");
        writeFileSync(
            script,
            [
                'const { register } = require("node:module");',
                'const { pathToFileURL } = require("node:url");',
                "register(pathToFileURL(`${__dirname}/loader.mjs`));",
                'import("node:path").then(() => process.stdout.write("imported\\n"));',
            ].join("\n"),
        );
        const run = Bun.spawn([NODE, script], {
            env: { ...process.env, NODE_OPTIONS: nodePreloadOptions({}) },
            stdout: "pipe",
            stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
            run.exited,
            new Response(run.stdout).text(),
            new Response(run.stderr).text(),
        ]);
        // Node 26 warns that `module.register` is deprecated; only the hook's failure matters here.
        expect(stderr).not.toContain("ERR_METHOD_NOT_IMPLEMENTED");
        expect({ code, stdout }).toEqual({ code: 0, stdout: "imported\n" });
    }, 60_000);

    // T572: a project's Vitest run died with `Cannot find module .../node_modules/vitest/suppress-warnings.cjs`
    // (the file Vitest's pool `--require`s into every forked worker) "via toli-node-preload.cjs", and was blamed on
    // toli. The file was missing from that install; the preload's runner-API resolve hook only sat in the chain every
    // resolution of every Node process went through. A project missing a module its processes load fails exactly as
    // it does without toli, and the preload is nowhere in the failure.
    test("a process missing a module its project preloads fails as it does without toli's preload, which stays out of it", async () => {
        const dir = tempDir("preload-missing");
        const script = join(dir, "main.cjs");
        writeFileSync(
            script,
            [
                'try { require("an-optional-dependency"); } catch (error) { process.stdout.write(`${error.code}\\n`); }',
                'import("another-optional-dependency").catch((error) => process.stdout.write(`${error.code}\\n`));',
            ].join("\n"),
        );
        const missing = join(dir, "node_modules", "vitest", "suppress-warnings.cjs");
        const run = async (argv: string[], nodeOptions: string) => {
            const child = Bun.spawn([NODE, ...argv], {
                env: { ...process.env, NODE_OPTIONS: nodeOptions },
                stdout: "pipe",
                stderr: "pipe",
            });
            const [code, stdout, stderr] = await Promise.all([
                child.exited,
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
            ]);
            return { code, stdout, stderr };
        };
        const preload = nodePreloadOptions({});
        const [optional, worker, bare] = await Promise.all([
            run([script], preload),
            run(["--require", missing, script], preload),
            run(["--require", missing, script], ""),
        ]);
        expect({ code: optional.code, stdout: optional.stdout }).toEqual({
            code: 0,
            stdout: "MODULE_NOT_FOUND\nERR_MODULE_NOT_FOUND\n",
        });
        expect(worker.code).toBe(bare.code);
        expect(worker.stderr).toContain(`Cannot find module '${missing}'`);
        expect(worker.stderr).not.toContain("toli-node-preload");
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
