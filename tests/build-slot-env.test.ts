// What `bin/toli build-slot` adds to the environment of the command it wraps: one slot's share of the cores, the Node
// heap cap and the slot marker, never a project's own variables (ports, keys) from the `.env` files of its checkout,
// which Bun loads from the directory it starts in unless told not to (bin/toli runs it with `--no-env-file`).
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { slotBox, start } from "./build-slot-fixture.ts";
import { TOLI_BIN, withProject } from "./helpers.ts";

/** The names build-slot may set or change for the command it runs (src/fleet/build-slots.ts `withBuildSlot`). */
const SLOT_VARIABLES: readonly string[] = [
    "CARGO_BUILD_JOBS",
    "RUST_TEST_THREADS",
    "NEXTEST_TEST_THREADS",
    "VITEST_MAX_WORKERS",
    "VITEST_MAX_THREADS",
    "VITEST_MAX_FORKS",
    "TOLI_SLOT_SHARE",
    "NODE_OPTIONS",
    "TOLI_BUILD_SLOT",
    "TOLI_BUILD_SLOT_HOLDER",
    // bin/toli puts the user's tool folders on PATH for every command (src/core/tool-path.ts).
    "PATH",
];

function parseEnv(text: string): Map<string, string> {
    const entries = new Map<string, string>();
    for (const entry of text.split("\0")) {
        const at = entry.indexOf("=");
        if (at > 0) entries.set(entry.slice(0, at), entry.slice(at + 1));
    }
    return entries;
}

describe("build-slot environment", () => {
    test("the wrapped command gets the caller's environment plus slot variables only, never the checkout's .env", async () => {
        const { box } = slotBox(1, 2);
        const checkout = withProject(box, "app");
        writeFileSync(join(checkout, ".env"), "APP_PORT=5432\nAPP_SECRET=not-for-builds\n");
        writeFileSync(join(checkout, ".env.local"), "APP_TOKEN=not-for-builds-either\n");
        const caller = join(box.root, ".caller-env");
        const wrapped = join(box.root, ".wrapped-env");
        const dump = (file: string) => ["sh", "-c", `env -0 > "${file}"`];
        const outside = await start(box, dump(caller), {}, checkout).done;
        expect(outside.code).toBe(0);
        // Through the launcher, as the cargo and bun shims call it.
        const inside = await start(box, [TOLI_BIN, "build-slot", "--", ...dump(wrapped)], {}, checkout).done;
        expect(inside.stderr).toBe("");
        expect(inside.code).toBe(0);
        const before = parseEnv(readFileSync(caller, "utf8"));
        const after = parseEnv(readFileSync(wrapped, "utf8"));
        const changed = [...after]
            .filter(([name, value]) => before.get(name) !== value && name !== "_" && name !== "SHLVL")
            .map(([name]) => name);
        expect(changed.filter((name) => !SLOT_VARIABLES.includes(name))).toEqual([]);
        expect(after.has("APP_PORT")).toBe(false);
        expect(after.has("APP_TOKEN")).toBe(false);
        expect(after.has("APP_SECRET")).toBe(false);
        expect(after.get("TOLI_BUILD_SLOT")).toBe("1");
        expect(after.get("CARGO_BUILD_JOBS")).toBe("2");
    }, 30_000);

    test("on a one-job share, a test binary the wrapped command's tests spawn is not put into libtest's serial mode", async () => {
        // libtest with RUST_TEST_THREADS=1 prints each test's name before running it, and a test binary a test spawns
        // inherits the variable, so its output lands on that name line (T3920). A value the caller set still stands.
        const { box } = slotBox(1, 1);
        const seen = join(box.root, ".grandchild-threads");
        const grandchild = `sh -c 'echo "\${RUST_TEST_THREADS:-unset}" >> "${seen}"'`;
        const wrapped = [TOLI_BIN, "build-slot", "--", "sh", "-c", grandchild];
        expect((await start(box, wrapped, { RUST_TEST_THREADS: "", CARGO_BUILD_JOBS: "" }).done).code).toBe(0);
        expect((await start(box, wrapped, { RUST_TEST_THREADS: "1", CARGO_BUILD_JOBS: "" }).done).code).toBe(0);
        expect(readFileSync(seen, "utf8").split("\n")).toEqual(["2", "1", ""]);
    }, 30_000);
});
