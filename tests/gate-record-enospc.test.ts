import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { GateRecord } from "../src/forge/gate-record.ts";
import { superviseRecipe } from "../src/forge/gate-supervise.ts";
import { until } from "./build-slot-fixture.ts";

// The runner supervises a real recipe process; on a loaded machine its start alone can take seconds.
setDefaultTimeout(60_000);

/** A full disk as the kernel shows it: the temp file is created, then writing its bytes fails with ENOSPC. */
function enospc(path: string): NodeJS.ErrnoException {
    const error = new Error(`ENOSPC: no space left on device, write '${path}'`) as NodeJS.ErrnoException;
    error.code = "ENOSPC";
    return error;
}

describe("gate record writes on a full disk", () => {
    let root = "";
    const saved = { root: process.env.TOLI_ROOT, minute: process.env.TOLI_RUN_MINUTE_MS };

    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "toli-enospc-"));
        process.env.TOLI_ROOT = root;
        // A 100 ms minute: with 60 stall minutes the runner polls every 600 ms and calls a stall only after 6 s.
        process.env.TOLI_RUN_MINUTE_MS = "100";
    });

    afterEach(() => {
        for (const [key, value] of [
            ["TOLI_ROOT", saved.root],
            ["TOLI_RUN_MINUTE_MS", saved.minute],
        ] as const) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
        rmSync(root, { recursive: true, force: true });
    });

    test("ENOSPC keeps the previous record, leaves no temp file, and the update lands on the next tick", async () => {
        const file = join(root, "state", "gates", "app", "tree-recipe.json");
        const record: GateRecord = {
            project: "app",
            sha: "0".repeat(40),
            tree: "1".repeat(40),
            // It prints only once told to: output before the runner read the log's size would never count as new.
            recipe: "while [ ! -e go ]; do sleep 0.05; done; echo one; sleep 3",
            dir: root,
            status: "running",
            pid: process.pid,
            startedAt: new Date().toISOString(),
            endedAt: null,
            lastOutputAt: null,
            exitCode: null,
            log: join(root, "gate.log"),
            stallMinutes: 60,
        };
        fs.mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${JSON.stringify(record, null, 4)}\n`);
        writeFileSync(record.log, "");
        const before = readFileSync(file, "utf8");

        const realWrite = fs.writeFileSync;
        let diskFull = true;
        let refused = 0;
        const write = spyOn(fs, "writeFileSync").mockImplementation(((...args: Parameters<typeof realWrite>) => {
            const [path] = args;
            if (diskFull && typeof path === "string" && path.endsWith(".tmp")) {
                realWrite(path, "");
                refused += 1;
                throw enospc(path);
            }
            return realWrite(...args);
        }) as typeof realWrite);
        const warnings: string[] = [];
        const stderr = spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
            warnings.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString());
            return true;
        });
        try {
            const run = superviseRecipe(file, record, ["sh", "-c", record.recipe], { ...process.env });
            // The recipe prints once, then nothing more: any later record update is a retry of that one.
            fs.writeFileSync(join(root, "go"), "");
            await until("the record write refused for a full disk", () => refused >= 2);
            expect(readdirSync(dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
            expect(readFileSync(file, "utf8")).toBe(before);

            diskFull = false;
            const result = await run;
            expect(result.end.code).toBe(0);
            const after = JSON.parse(readFileSync(file, "utf8")) as GateRecord;
            expect(after.lastOutputAt).not.toBeNull();
            expect(after.status).toBe("running");
            expect(readdirSync(dirname(file)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
            // One line names the failure for the whole full-disk window, not one per refused write.
            expect(warnings.filter((line) => line.includes("ENOSPC"))).toHaveLength(1);
        } finally {
            stderr.mockRestore();
            write.mockRestore();
        }
    });
});
