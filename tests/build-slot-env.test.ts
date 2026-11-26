// T61: `bin/toli build-slot` started in a project's checkout handed the project's `.env` / `.env.development` to its
// command (PORT, POSTGRES_CONNECTION_URI, ...), because Bun loads the dotenv files of its working directory into every
// script it runs. The launcher runs Bun with `--no-env-file`, so the command sees the caller's environment plus toli's
// own slot variables, nothing from the folder's dotenv files.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { slotBox, start } from "./build-slot-fixture.ts";
import { TOLI_BIN } from "./helpers.ts";

describe("build-slot environment", () => {
    test("a variable the caller lacks stays absent in the command, whatever dotenv files its folder holds", async () => {
        const { box } = slotBox(1, 2);
        for (const file of [".env", ".env.development", ".env.local"])
            writeFileSync(join(box.root, file), `T61_DOTENV_PROBE=${file}\nPORT=52535\n`);
        const seen = join(box.root, ".seen");
        const report = `echo "probe=\${T61_DOTENV_PROBE-absent} port=\${PORT-absent} slot=\${TOLI_BUILD_SLOT-absent}" > "${seen}"`;
        // The launcher itself, as a shell, a shim or a hook runs it (its shell line picks Bun's flags), with neither
        // variable in its environment.
        const argv = ["/usr/bin/env", "-u", "T61_DOTENV_PROBE", "-u", "PORT", TOLI_BIN, "build-slot", "--"];
        const result = await start(box, [...argv, "sh", "-c", report]).done;
        expect(result.stderr).toBe("");
        expect(result.code).toBe(0);
        expect(readFileSync(seen, "utf8")).toBe("probe=absent port=absent slot=1\n");
    }, 60_000);
});
