import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
    chmodSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { openProbe } from "../src/jawans/open-files.ts";
import { scrubCommand } from "../src/jawans/scrub.ts";
import { rewriteWithBackup } from "../src/jawans/scrub-files.ts";
import { inProcess, tempDir } from "./helpers.ts";
import { FAKE } from "./redact-fixture.ts";
import { ESCAPED_LEAK, finishedRun, SECRETS } from "./scrub-fixture.ts";

setDefaultTimeout(60_000);

/** A process that opens `file`, writes a line, tells the test, waits for `go`, then writes a second line. */
const WRITER = `
import { closeSync, existsSync, openSync, writeFileSync, writeSync } from "node:fs";
const [file, ready, go] = process.argv.slice(2);
const fd = openSync(file, "a");
writeSync(fd, "first line from the writer\\n");
writeFileSync(ready, "1");
while (!existsSync(go)) await Bun.sleep(20);
writeSync(fd, "second line from the writer\\n");
closeSync(fd);
`;

// Polling real time on purpose: the writer is a separate OS process whose progress nothing in-process signals.
async function until(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 500 && !condition(); attempt++) await Bun.sleep(20);
    expect(condition()).toBe(true);
}

describe("scrub --apply never rewrites a file another process has open", () => {
    test("a writer holding the log across the scrub keeps writing to the named file", async () => {
        const { box, run } = await finishedRun();
        const dir = tempDir("writer");
        const script = join(dir, "writer.ts");
        const ready = join(dir, "ready");
        const go = join(dir, "go");
        writeFileSync(script, WRITER);
        const writer = Bun.spawn([process.execPath, script, run.logPath, ready, go], { stdout: "ignore" });
        try {
            await until(() => existsSync(ready));
            const output = box.ok(["scrub", "--apply"]);
            expect(output).toContain("output.log: open");
            for (const secret of SECRETS) expect(output).not.toContain(secret);
            // The held file is untouched and has no backup; the unheld session log was scrubbed.
            expect(readFileSync(run.logPath, "utf8")).toContain(FAKE.password);
            expect(existsSync(`${run.logPath}.pre-scrub`)).toBe(false);
            writeFileSync(go, "1");
            await writer.exited;
            const log = readFileSync(run.logPath, "utf8");
            expect(log).toContain("first line from the writer\n");
            expect(log.endsWith("second line from the writer\n")).toBe(true);
        } finally {
            writer.kill();
        }
        // With the writer gone the file is scrubbed and keeps both lines.
        box.ok(["scrub", "--apply"]);
        const after = readFileSync(run.logPath, "utf8");
        expect(after).not.toContain(FAKE.password);
        expect(after.endsWith("second line from the writer\n")).toBe(true);
    });

    test("a dry run also says which files are open", async () => {
        const { box, session } = await finishedRun();
        const output = inProcess(box.root, () => {
            scrubCommand([], (file) => file === session);
        });
        expect(output).toContain("would skip");
        expect(output).toContain("2026-11-26.jsonl: open");
        expect(output).toContain("would scrub");
    });

    test("when the probe cannot answer, nothing is rewritten and it says why in one line", async () => {
        const { box, run, session } = await finishedRun();
        let code = -1;
        const output = inProcess(box.root, () => {
            code = scrubCommand(["--apply"], () => {
                throw new Error("lsof failed (exit 2)");
            });
        });
        expect(code).toBe(1);
        expect(output.split("\n").filter((line) => line.includes("cannot tell whether"))).toHaveLength(1);
        expect(output).toContain("lsof failed (exit 2)");
        expect(readFileSync(run.logPath, "utf8")).toContain(FAKE.password);
        expect(readFileSync(session, "utf8")).toContain(FAKE.apiKey);
        expect(existsSync(`${run.logPath}.pre-scrub`)).toBe(false);
        for (const secret of SECRETS) expect(output).not.toContain(secret);
    });

    test("a file opened after the first look is caught by the look before the rename, and leaves no backup", () => {
        const dir = tempDir("scrub-race");
        const file = join(dir, "a.log");
        writeFileSync(file, "secret\n");
        const { size, mtimeMs } = statSync(file);
        expect(rewriteWithBackup(file, Buffer.from("secret\n"), "masked\n", size, mtimeMs, () => true)).toBe("open");
        expect(readFileSync(file, "utf8")).toBe("secret\n");
        expect(readdirSync(dir)).toEqual(["a.log"]);
    });

    test("a probe that throws mid-rewrite leaves the file, no backup and no temp file", () => {
        const dir = tempDir("scrub-throw");
        const file = join(dir, "a.log");
        writeFileSync(file, "secret\n");
        const { size, mtimeMs } = statSync(file);
        expect(() =>
            rewriteWithBackup(file, Buffer.from("secret\n"), "masked\n", size, mtimeMs, () => {
                throw new Error("probe failed");
            }),
        ).toThrow("probe failed");
        expect(readFileSync(file, "utf8")).toBe("secret\n");
        expect(readdirSync(dir)).toEqual(["a.log"]);
    });

    test("the real probe sees a descriptor held in this process, and its release", () => {
        const file = join(tempDir("probe"), "held.log");
        writeFileSync(file, "x\n");
        expect(openProbe(file)).toBe(false);
        const fd = openSync(file, "r");
        try {
            expect(openProbe(file)).toBe(true);
        } finally {
            closeSync(fd);
        }
        expect(openProbe(file)).toBe(false);
    });
});

describe("scrub skips the session dirs of work toli's records show running", () => {
    test("a running headless job (state/runs/<id>.json with a live pid)", async () => {
        const { box } = await finishedRun();
        const id = "20261126T000000Z-abc123";
        const record = join(box.root, "state", "runs", `${id}.json`);
        mkdirSync(dirname(record), { recursive: true });
        writeFileSync(
            record,
            JSON.stringify({ runId: id, pid: process.pid, from: "m", task: null, startedAt: "t", title: "job x" }),
        );
        const jobDir = join(box.root, "state", "job-sessions", id);
        mkdirSync(jobDir, { recursive: true });
        const file = join(jobDir, "s.jsonl");
        writeFileSync(file, `${ESCAPED_LEAK}\n`);
        const output = box.ok(["scrub", "--apply"]);
        expect(output).toContain(`${id} (running)`);
        expect(readFileSync(file, "utf8")).toContain(FAKE.apiKey);
        rmSync(record);
        box.ok(["scrub", "--apply"]);
        expect(readFileSync(file, "utf8")).not.toContain(FAKE.apiKey);
    });

    test("a lead session in use (a live `lead attach` marker)", async () => {
        const { box } = await finishedRun();
        const marker = join(box.root, "state", "lead", "attach.json");
        const sessions = join(box.root, "state", "lead", "sessions");
        mkdirSync(sessions, { recursive: true });
        writeFileSync(marker, JSON.stringify({ pid: process.pid, startedAt: "t" }));
        const file = join(sessions, "s.jsonl");
        writeFileSync(file, `${ESCAPED_LEAK}\n`);
        const output = box.ok(["scrub", "--apply"]);
        expect(output).toContain("lead (turn or session running)");
        expect(readFileSync(file, "utf8")).toContain(FAKE.apiKey);
        rmSync(marker);
        box.ok(["scrub", "--apply"]);
        expect(readFileSync(file, "utf8")).not.toContain(FAKE.apiKey);
    });
});

describe("scrub reports a file it cannot handle and goes on", () => {
    test("an unreadable file: `failed: EACCES`, the others scrubbed, exit code 1", async () => {
        const { box, run, session } = await finishedRun();
        chmodSync(session, 0o000);
        try {
            const result = box.toli(["scrub", "--apply"]);
            expect(result.code).toBe(1);
            expect(result.stdout).toContain("failed");
            expect(result.stdout).toContain("2026-11-26.jsonl: EACCES");
            expect(result.stdout).not.toContain("Error:");
            expect(result.stderr).not.toContain("    at ");
            expect(readFileSync(run.logPath, "utf8")).not.toContain(FAKE.password);
        } finally {
            chmodSync(session, 0o600);
        }
        expect(readFileSync(session, "utf8")).toContain(FAKE.apiKey);
    });

    test("a directory that cannot take the backup: `failed`, the file untouched, nothing left behind", async () => {
        const { box, run, session } = await finishedRun();
        const dir = dirname(session);
        chmodSync(dir, 0o500);
        try {
            const result = box.toli(["scrub", "--apply"]);
            expect(result.code).toBe(1);
            expect(result.stdout).toContain("2026-11-26.jsonl: EACCES");
            expect(readFileSync(session, "utf8")).toContain(FAKE.apiKey);
            expect(readdirSync(dir)).toEqual(["2026-11-26.jsonl"]);
            expect(readFileSync(run.logPath, "utf8")).not.toContain(FAKE.password);
        } finally {
            chmodSync(dir, 0o700);
        }
    });
});
