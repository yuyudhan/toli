import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mask } from "../src/jawans/redact.ts";
import { redactionChecks } from "../src/setup/redact-check.ts";
import { inProcess, type Sandbox, tempDir } from "./helpers.ts";
import { brief, coordinator, type Run, spawnJson, waitFor } from "./jawan-fixture.ts";
import { FAKE, PEM } from "./redact-fixture.ts";

setDefaultTimeout(30_000);

const LEAK = `${JSON.stringify([{ user: "ana", password: FAKE.password }])}\nAuthorization: Bearer ${FAKE.bearer}\n${PEM}\n`;
const ESCAPED_LEAK = JSON.stringify({ type: "toolResult", text: `{"api_key": "${FAKE.apiKey}"}` });

type Finished = { box: Sandbox; run: Run; session: string };

/** A finished run whose log and session log hold secrets (as runs from before redaction do). */
async function finishedRun(): Promise<Finished> {
    const box = coordinator();
    box.stub("omp", "echo 'ordinary line'");
    const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
    const run = await waitFor(box, started.id, (entry) => entry.inbox !== null);
    appendFileSync(run.logPath, LEAK);
    const record = JSON.parse(readFileSync(join(box.root, "state", "jawans", `${run.id}.json`), "utf8")) as {
        sessionDir?: string;
        runDir: string;
    };
    const dir = record.sessionDir ?? join(record.runDir, "session");
    mkdirSync(dir, { recursive: true });
    const session = join(dir, "2026-11-26.jsonl");
    writeFileSync(session, `${ESCAPED_LEAK}\n`);
    return { box, run, session };
}

const SECRETS = [FAKE.password, FAKE.bearer, FAKE.pemBody.slice(0, 32), FAKE.apiKey];

describe("bin/toli scrub", () => {
    test("--dry-run names files and counts, prints no value, and writes nothing", async () => {
        const { box, run, session } = await finishedRun();
        const before = readFileSync(run.logPath, "utf8");
        const output = box.ok(["scrub", "--dry-run"]);
        expect(output).toContain("would scrub");
        expect(output).toContain("output.log");
        expect(output).toContain("2026-11-26.jsonl");
        for (const secret of SECRETS) expect(output).not.toContain(secret);
        expect(readFileSync(run.logPath, "utf8")).toBe(before);
        expect(readFileSync(session, "utf8")).toContain(FAKE.apiKey);
    });

    test("masks the run log and the session log, keeping everything else and the file times", async () => {
        const { box, run, session } = await finishedRun();
        const old = new Date("2026-01-02T03:04:05Z");
        utimesSync(run.logPath, old, old);
        const output = box.ok(["scrub"]);
        expect(output).toContain("scrubbed");
        for (const secret of SECRETS) expect(output).not.toContain(secret);
        const log = readFileSync(run.logPath, "utf8");
        for (const secret of SECRETS) expect(log).not.toContain(secret);
        expect(log).toContain("ordinary line");
        expect(log).toContain('"user":"ana"');
        expect(log).toContain(mask("private-key"));
        expect(statSync(run.logPath).mtime.getTime()).toBe(old.getTime());
        const text = readFileSync(session, "utf8");
        expect(text).not.toContain(FAKE.apiKey);
        expect(JSON.parse(text.trim())).toEqual({ type: "toolResult", text: `{"api_key": "${mask("secret-field")}"}` });
        // A second run finds nothing left.
        expect(box.ok(["scrub"])).toContain("0 values masked");
    });

    test("--since leaves older files alone", async () => {
        const { box, run } = await finishedRun();
        const old = new Date("2026-01-02T03:04:05Z");
        utimesSync(run.logPath, old, old);
        box.ok(["scrub", "--since", "2026-06-01"]);
        expect(readFileSync(run.logPath, "utf8")).toContain(FAKE.password);
        box.ok(["scrub", "--since", "2025-01-01"]);
        expect(readFileSync(run.logPath, "utf8")).not.toContain(FAKE.password);
        expect(box.toli(["scrub", "--since", "not a date"]).code).not.toBe(0);
    });

    test("never follows a symlink or touches a file outside toli's dirs", async () => {
        const { box, run } = await finishedRun();
        const elsewhere = join(tempDir("scrub-outside"), "notes.log");
        writeFileSync(elsewhere, LEAK);
        symlinkSync(elsewhere, join(run.logPath, "..", "linked.log"));
        box.ok(["scrub"]);
        expect(readFileSync(elsewhere, "utf8")).toBe(LEAK);
    });

    test("skips the files of a run that is still active", async () => {
        const box = coordinator();
        box.stub("omp", "sleep 5");
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        appendFileSync(started.logPath, LEAK);
        const output = box.ok(["scrub"]);
        expect(output).toContain(`skipped active runs`);
        expect(output).toContain(started.id);
        expect(readFileSync(started.logPath, "utf8")).toContain(FAKE.password);
        box.ok(["run", "kill", started.id]);
    });
});

describe("doctor's redaction check", () => {
    test("is ok on clean logs and warns with paths and counts, never values, once a log leaks", async () => {
        const { box, run } = await finishedRun();
        box.ok(["scrub"]);
        const clean = inProcess(box.root, () => {
            expect(redactionChecks()).toEqual([
                expect.objectContaining({
                    level: "ok",
                    name: "redaction",
                    detail: expect.stringContaining("no unredacted"),
                }),
            ]);
        });
        expect(clean).toBe("");
        appendFileSync(run.logPath, `${JSON.stringify({ api_key: FAKE.apiKey })}\n`);
        inProcess(box.root, () => {
            const [check] = redactionChecks();
            expect(check?.level).toBe("warn");
            expect(check?.detail).toContain("output.log (1)");
            expect(check?.detail).toContain("bin/toli scrub");
            for (const secret of SECRETS) expect(check?.detail).not.toContain(secret);
        });
    });
});
