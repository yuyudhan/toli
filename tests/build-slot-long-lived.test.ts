// T3148: `bin/toli build-slot -- just dev` ran a dev app in a heavy-build slot and held it for 3 h 25 min, so every
// other build on the machine waited. build-slot refuses a long-running dev server or watcher with a hint to build under
// the slot and run the app outside it (src/fleet/long-lived-command.ts), and still runs one-shot recipes and scripts.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isLongLivedCommand } from "../src/fleet/long-lived-command.ts";
import { runs, slotBox, start, toliArgs, until } from "./build-slot-fixture.ts";

describe("long-running commands under build-slot", () => {
    test("a dev server never holds a slot: `build-slot -- just dev` is refused and the next build runs at once", async () => {
        const { box, log } = slotBox(1, 2);
        const ran = join(box.root, ".just-runs");
        const stop = join(box.root, ".just-stop");
        // A `just` that serves until told to stop (or this test is gone), as a dev app does.
        box.stub(
            "just",
            [
                `echo "$*" >> "${ran}"`,
                `while [ ! -e "${stop}" ] && kill -0 ${process.pid} 2>/dev/null; do sleep 0.1; done`,
            ].join("\n"),
        );
        const dev = start(box, toliArgs("build-slot", "--", "just", "dev"));
        let settled = false;
        void dev.done.then(() => {
            settled = true;
        });
        try {
            // Either build-slot refuses it, or the dev app starts serving in the slot (the hold T3148 saw).
            await until("build-slot to refuse `just dev` or start it", () => settled || existsSync(ran));
            expect(existsSync(ran)).toBe(false);
            const refused = await dev.done;
            expect(refused.code).not.toBe(0);
            expect(refused.stderr).toContain('refusing to run "just dev" in a heavy-build slot');
            expect(refused.stderr).toContain("without build-slot");
            const build = await start(box, toliArgs("build-slot", "--", "cargo", "build"), { STUB_LABEL: "b" }).done;
            expect(build.code).toBe(0);
            expect(runs(log).map((run) => run.label)).toEqual(["b"]);
        } finally {
            writeFileSync(stop, "");
            await dev.done;
        }
    }, 30_000);

    test("one-shot recipes and scripts still run in a slot", async () => {
        const { box } = slotBox(1, 2);
        const ran = join(box.root, ".runs");
        for (const tool of ["just", "npm"]) box.stub(tool, `echo "${tool} $*" >> "${ran}"`);
        for (const argv of [
            ["just", "build"],
            ["just", "dev-build"],
            ["npm", "run", "build"],
        ]) {
            const result = await start(box, toliArgs("build-slot", "--", ...argv)).done;
            expect(result.stderr).toBe("");
            expect(result.code).toBe(0);
        }
        expect(readFileSync(ran, "utf8")).toBe("just build\njust dev-build\nnpm run build\n");
    }, 30_000);

    test("dev servers and watchers are recognised through runners and wrappers", () => {
        for (const command of [
            ["just", "dev"],
            ["just", "--justfile", "app/justfile", "serve"],
            ["make", "-C", "web", "watch"],
            ["/usr/local/bin/just", "start"],
            ["npm", "start"],
            ["npm", "run", "dev"],
            ["pnpm", "--filter", "web", "dev"],
            ["yarn", "dev:web"],
            ["bun", "run", "dev"],
            ["deno", "task", "dev"],
            ["npx", "vite"],
            ["bunx", "next", "dev"],
            ["pnpm", "exec", "vite", "--port", "3000"],
            ["vite"],
            ["vite", "preview"],
            ["cargo", "watch", "-x", "run"],
            ["cargo", "leptos", "watch"],
            ["trunk", "serve"],
            ["tsc", "--watch"],
            ["bun", "test", "--watch"],
            ["nodemon", "server.js"],
            ["nice", "-n", "19", "just", "dev"],
            ["env", "PORT=3000", "npm", "run", "dev"],
            ["sh", "-c", "cd web && npm run dev"],
            ["bash", "-lc", "just build; just dev"],
        ])
            expect({ command, longLived: isLongLivedCommand(command) }).toEqual({ command, longLived: true });
        for (const command of [
            ["just", "build"],
            ["just", "test", "dev"],
            ["just", "dev-build"],
            ["make", "all"],
            ["npm", "test"],
            ["npm", "run", "build"],
            ["pnpm", "--filter", "web", "build"],
            ["bun", "test"],
            ["vite", "build"],
            ["vite", "--mode", "production", "build"],
            ["next", "build"],
            ["cargo", "build"],
            ["cargo", "test", "--", "dev"],
            ["cargo", "leptos", "build"],
            ["tsc", "--watch=false"],
            ["nice", "-n", "19", "cargo", "check"],
            ["sh", "-c", "just build && cargo test"],
            ["sh", "-c", "cat app-watch"],
        ])
            expect({ command, longLived: isLongLivedCommand(command) }).toEqual({ command, longLived: false });
    });
});
