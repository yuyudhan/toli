import { describe, expect, setDefaultTimeout, test } from "bun:test";
import {
    appendFileSync,
    chmodSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mask } from "../src/jawans/redact.ts";
import { resetRedactor } from "../src/jawans/redact-config.ts";
import { rewriteWithBackup, scrubFiles } from "../src/jawans/scrub-files.ts";
import { redactionChecks } from "../src/setup/redact-check.ts";
import { inProcess, tempDir } from "./helpers.ts";
import { brief, coordinator, spawnJson } from "./jawan-fixture.ts";
import { FAKE } from "./redact-fixture.ts";
import { finishedRun, LEAK, SECRETS } from "./scrub-fixture.ts";

setDefaultTimeout(30_000);

describe("bin/toli scrub", () => {
    test("is a dry run unless --apply is given: names files and counts, prints no value, writes nothing", async () => {
        const { box, run, session } = await finishedRun();
        const before = readFileSync(run.logPath, "utf8");
        for (const flags of [[], ["--dry-run"]]) {
            const output = box.ok(["scrub", ...flags]);
            expect(output).toContain("would scrub");
            expect(output).toContain("output.log");
            expect(output).toContain("2026-11-26.jsonl");
            expect(output).toContain("dry run");
            for (const secret of SECRETS) expect(output).not.toContain(secret);
        }
        expect(readFileSync(run.logPath, "utf8")).toBe(before);
        expect(readFileSync(session, "utf8")).toContain(FAKE.apiKey);
        expect(readdirSync(dirname(run.logPath)).filter((name) => name.endsWith(".pre-scrub"))).toEqual([]);
        expect(box.toli(["scrub", "--apply", "--dry-run"]).code).not.toBe(0);
    });

    test("masks the run log and the session log, keeping everything else and the file times", async () => {
        const { box, run, session } = await finishedRun();
        const old = new Date("2026-01-02T03:04:05Z");
        utimesSync(run.logPath, old, old);
        const output = box.ok(["scrub", "--apply"]);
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
        expect(box.ok(["scrub"])).toContain("0 with secrets, 0 values would be masked");
    });

    test("--since leaves older files alone", async () => {
        const { box, run } = await finishedRun();
        const old = new Date("2026-01-02T03:04:05Z");
        utimesSync(run.logPath, old, old);
        box.ok(["scrub", "--since", "2026-06-01", "--apply"]);
        expect(readFileSync(run.logPath, "utf8")).toContain(FAKE.password);
        box.ok(["scrub", "--since", "2025-01-01", "--apply"]);
        expect(readFileSync(run.logPath, "utf8")).not.toContain(FAKE.password);
        expect(box.toli(["scrub", "--since", "not a date"]).code).not.toBe(0);
    });

    test("never follows a symlink or touches a file outside toli's dirs", async () => {
        const { box, run } = await finishedRun();
        const elsewhere = join(tempDir("scrub-outside"), "notes.log");
        writeFileSync(elsewhere, LEAK);
        symlinkSync(elsewhere, join(run.logPath, "..", "linked.log"));
        box.ok(["scrub", "--apply"]);
        expect(readFileSync(elsewhere, "utf8")).toBe(LEAK);
    });

    test("skips the files of a run that is still active", async () => {
        const box = coordinator();
        box.stub("omp", "sleep 5");
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        appendFileSync(started.logPath, LEAK);
        const output = box.ok(["scrub", "--apply"]);
        expect(output).toContain(`skipped active runs`);
        expect(output).toContain(started.id);
        expect(readFileSync(started.logPath, "utf8")).toContain(FAKE.password);
        box.ok(["run", "kill", started.id]);
    });
});

describe("scrub --apply: backups and the files omp writes beside its session log", () => {
    test("keeps the original byte for byte beside the file (mode 0600), and replaces the file atomically", async () => {
        const { box, run } = await finishedRun();
        const original = readFileSync(run.logPath);
        const mode = statSync(run.logPath).mode & 0o777;
        const output = box.ok(["scrub", "--apply"]);
        const backup = `${run.logPath}.pre-scrub`;
        expect(readFileSync(backup).equals(original)).toBe(true);
        expect(statSync(backup).mode & 0o777).toBe(0o600);
        expect(statSync(run.logPath).mode & 0o777).toBe(mode);
        expect(readdirSync(dirname(run.logPath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
        expect(output).toContain("original kept as");
        expect(output).toContain("originals kept");
        for (const secret of SECRETS) expect(output).not.toContain(secret);
    });

    test("never overwrites a backup: a file whose backup exists is left as it is", async () => {
        const { box, run } = await finishedRun();
        box.ok(["scrub", "--apply"]);
        const backup = `${run.logPath}.pre-scrub`;
        const first = readFileSync(backup);
        appendFileSync(run.logPath, `${JSON.stringify({ api_key: FAKE.apiKey })}\n`);
        const blocked = box.ok(["scrub", "--apply"]);
        expect(blocked).toContain("already exists");
        expect(readFileSync(run.logPath, "utf8")).toContain(FAKE.apiKey);
        expect(readFileSync(backup).equals(first)).toBe(true);
        rmSync(backup);
        box.ok(["scrub", "--apply"]);
        expect(readFileSync(run.logPath, "utf8")).not.toContain(FAKE.apiKey);
    });

    test("a file that changed since it was read is not written and leaves no backup", () => {
        const dir = tempDir("scrub-unit");
        const file = join(dir, "a.log");
        writeFileSync(file, "one\n");
        const { size, mtimeMs } = statSync(file);
        appendFileSync(file, "two\n");
        expect(rewriteWithBackup(file, Buffer.from("one\n"), "masked\n", size, mtimeMs, () => false)).toBe("changed");
        expect(readFileSync(file, "utf8")).toBe("one\ntwo\n");
        expect(readdirSync(dir)).toEqual(["a.log"]);
    });

    test("masks omp's raw bash and eval output files and local/N.log, not other files or symlinks", async () => {
        const { box, session } = await finishedRun();
        const dir = dirname(session);
        mkdirSync(join(dir, "local"), { recursive: true });
        const raw = [join(dir, "3.bash.log"), join(dir, "4.eval.log"), join(dir, "local", "5.log")];
        for (const file of raw) writeFileSync(file, LEAK);
        const other = join(dir, "notes.log");
        writeFileSync(other, LEAK);
        const elsewhere = join(tempDir("scrub-outside"), "6.bash.log");
        writeFileSync(elsewhere, LEAK);
        symlinkSync(elsewhere, join(dir, "6.bash.log"));
        const dry = box.ok(["scrub"]);
        for (const name of ["3.bash.log", "4.eval.log", "local/5.log"]) expect(dry).toContain(name);
        box.ok(["scrub", "--apply"]);
        for (const file of raw) {
            for (const secret of SECRETS) expect(readFileSync(file, "utf8")).not.toContain(secret);
            expect(readFileSync(`${file}.pre-scrub`, "utf8")).toBe(LEAK);
        }
        expect(readFileSync(other, "utf8")).toBe(LEAK);
        expect(readFileSync(elsewhere, "utf8")).toBe(LEAK);
    });
});

describe("doctor's redaction check", () => {
    test("is ok on clean logs and warns with paths and counts, never values, once a log leaks", async () => {
        const { box, run } = await finishedRun();
        box.ok(["scrub", "--apply"]);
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

    test("reads the newest files first, so a time limit cuts the oldest", async () => {
        const { box, run, session } = await finishedRun();
        utimesSync(run.logPath, new Date("2026-01-02T03:04:05Z"), new Date("2026-01-02T03:04:05Z"));
        utimesSync(session, new Date("2026-02-02T03:04:05Z"), new Date("2026-02-02T03:04:05Z"));
        inProcess(box.root, () => {
            const { files } = scrubFiles();
            const times = files.map((file) => statSync(file).mtimeMs);
            expect(times).toEqual([...times].sort((a, b) => b - a));
            expect(files.indexOf(session)).toBeLessThan(files.indexOf(run.logPath));
        });
    });

    test("names a secrets folder it cannot read instead of failing", async () => {
        const { box } = await finishedRun();
        const secretsDir = tempDir("secrets");
        const locked = join(secretsDir, "locked");
        mkdirSync(locked);
        mkdirSync(join(box.root, "config"), { recursive: true });
        writeFileSync(join(box.root, "config", "redact.json"), JSON.stringify({ secretsDirs: [secretsDir] }));
        chmodSync(locked, 0o000);
        try {
            inProcess(box.root, () => {
                resetRedactor();
                const checks = redactionChecks();
                expect(checks.map((check) => check.level)).toContain("warn");
                expect(checks.some((check) => check.detail.includes(locked))).toBe(true);
            });
        } finally {
            chmodSync(locked, 0o700);
            resetRedactor();
        }
    });
});
