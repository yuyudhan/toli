import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runTee, type TeeResult } from "../src/core/util.ts";
import { mask } from "../src/jawans/redact.ts";
import { tempDir } from "./helpers.ts";
import { brief, coordinator, spawnJson, waitFor } from "./jawan-fixture.ts";
import { FAKE, PEM } from "./redact-fixture.ts";

setDefaultTimeout(30_000);

const quote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

/** A harness that prints what an unlucky `jq` listing would: passwords, an api key, a bearer header, a key block. */
function leakyHarness(): string {
    const half = Math.floor(FAKE.password.length / 2);
    return [
        "echo 'T9 starting'",
        `printf '%s\\n' ${quote(JSON.stringify([{ user: "ana", password: FAKE.password, api_key: FAKE.apiKey }], null, 2))}`,
        `echo ${quote(`Authorization: Bearer ${FAKE.bearer}`)}`,
        `printf '%s\\n' ${quote(PEM)}`,
        `echo ${quote(`stderr says api_key=${FAKE.apiKey}`)} >&2`,
        // A secret split across two writes, with a pause between them.
        `printf '%s' ${quote(`{"password": "${FAKE.password.slice(0, half)}`)}`,
        "sleep 0.4",
        `printf '%s\\n' ${quote(`${FAKE.password.slice(half)}"}`)}`,
        "echo '12 pass, 0 fail'",
        `printf '%s' ${quote(`last words, no newline: client_secret=${FAKE.clientSecret}`)}`,
        "exit 3",
    ].join("\n");
}

const SECRETS = [FAKE.password, FAKE.apiKey, FAKE.bearer, FAKE.pemBody.slice(0, 32), FAKE.clientSecret];

describe("a spawned jawan's output is redacted before it is written", () => {
    test("the run log, the report tail and the exit code", async () => {
        const box = coordinator();
        box.stub("omp", leakyHarness());
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const done = await waitFor(box, started.id, (run) => run.inbox !== null);
        expect(done.status).toBe("failed");
        expect(done.exitCode).toBe(3);

        const log = readFileSync(done.logPath, "utf8");
        const report = readFileSync(done.inbox ?? "", "utf8");
        for (const text of [log, report]) {
            for (const secret of SECRETS) expect(text).not.toContain(secret);
            expect(text).toContain(mask("secret-field"));
            expect(text).toContain(mask("authorization-header"));
            expect(text).toContain(mask("private-key"));
            // What is not a secret comes through as printed, keys included.
            expect(text).toContain("T9 starting");
            expect(text).toContain('"user": "ana"');
            expect(text).toContain("12 pass, 0 fail");
            expect(text).toContain("last words, no newline: client_secret=");
        }
        expect(log).toContain(`stderr says api_key=${mask("secret-field")}`);
    });

    test("an ordinary run's log is byte for byte what the harness printed", async () => {
        const box = coordinator();
        const lines = [
            "tests/a.test.ts:",
            "(pass) parses a brief [0.42ms]",
            '{"id": 7, "title": "Fix the build", "max_tokens": 4096}',
            "naïve café — 🎉",
        ];
        box.stub("omp", lines.map((line) => `printf '%s\\n' ${quote(line)}`).join("\n"));
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const done = await waitFor(box, started.id, (run) => run.inbox !== null);
        expect(done.status).toBe("done");
        expect(readFileSync(done.logPath, "utf8")).toBe(`${lines.join("\n")}\n`);
    });

    test("config/redact.json adds named rules, and the values of a secrets dir and the root .env are masked", async () => {
        const box = coordinator();
        const secretsDir = tempDir("secrets");
        writeFileSync(join(secretsDir, "team.json"), JSON.stringify({ shared: FAKE.dbPassword + FAKE.clientSecret }));
        mkdirSync(join(box.root, "config"), { recursive: true });
        writeFileSync(
            join(box.root, "config", "redact.json"),
            JSON.stringify({ rules: [{ name: "ticket-key", pattern: "INT-\\d{6}" }], secretsDirs: [secretsDir] }),
        );
        writeFileSync(join(box.root, ".env"), `FORGE_API_TOKEN=${FAKE.apiKey}\n`);
        box.stub(
            "omp",
            [
                "echo 'see INT-123456'",
                `echo ${quote(`pw ${FAKE.dbPassword}${FAKE.clientSecret} done`)}`,
                `echo ${quote(`forge ${FAKE.apiKey} used`)}`,
            ].join("\n"),
        );
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const done = await waitFor(box, started.id, (run) => run.inbox !== null);
        expect(readFileSync(done.logPath, "utf8")).toBe(
            [`see ${mask("ticket-key")}`, `pw ${mask("file-value")} done`, `forge ${mask("env-value")} used`, ""].join(
                "\n",
            ),
        );
    });

    test("a malformed config/redact.json costs the built-in rules nothing", async () => {
        const box = coordinator();
        mkdirSync(join(box.root, "config"), { recursive: true });
        writeFileSync(join(box.root, "config", "redact.json"), "{ not json");
        box.stub("omp", `echo ${quote(`Authorization: Bearer ${FAKE.bearer}`)}`);
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const done = await waitFor(box, started.id, (run) => run.inbox !== null);
        expect(readFileSync(done.logPath, "utf8")).toContain(`Authorization: Bearer ${mask("authorization-header")}`);
    });

    test("a background process the harness leaves holding its output open neither hangs nor fails the run", async () => {
        const box = coordinator();
        box.stub("omp", ["sleep 8 &", "echo 'main work done'"].join("\n"));
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const done = await waitFor(box, started.id, (run) => run.inbox !== null);
        expect(done.status).toBe("done");
        expect(readFileSync(done.logPath, "utf8")).toBe("main work done\n");
    });

    test("the harness outlives a supervisor that dies, and what it prints later is still masked", async () => {
        const box = coordinator();
        box.stub(
            "omp",
            ["sleep 2", "echo 'after the supervisor died'", `echo ${quote(`api_key=${FAKE.apiKey}`)}`].join("\n"),
        );
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const running = await waitFor(box, started.id, (run) => run.pid !== null);
        process.kill(running.supervisorPid ?? 0, "SIGKILL");
        // Polling real time: the harness is a detached OS process whose later output nothing in-process signals.
        let log = "";
        for (let attempt = 0; attempt < 100 && !log.includes("api_key="); attempt++) {
            await Bun.sleep(100);
            log = readFileSync(running.logPath, "utf8");
        }
        expect(log).toBe(`after the supervisor died\napi_key=${mask("secret-field")}\n`);
    });
});

describe("messages and reports", () => {
    test("an inbox item and a talk to this machine are masked when written", () => {
        const box = coordinator();
        const body = `jq output: ${JSON.stringify({ password: FAKE.password, name: "ana" })}`;
        box.ok(["inbox", "add", "--from", "m2", "--title", `leak api_key=${FAKE.apiKey}`], { stdin: body });
        box.ok(["talk", "m1", body]);
        const inbox = join(box.root, "data", "inbox");
        const files = Bun.spawnSync(["ls", inbox]).stdout.toString().trim().split("\n");
        expect(files.length).toBeGreaterThanOrEqual(2);
        for (const file of files) {
            const text = readFileSync(join(inbox, file), "utf8");
            expect(text).not.toContain(FAKE.password);
            expect(text).not.toContain(FAKE.apiKey);
            expect(text).toContain('"name":"ana"');
        }
    });
});

describe("runTee (bin/toli exec's omp)", () => {
    test("the log and what the caller sees are masked, the exit code is the child's", async () => {
        const dir = tempDir("tee");
        const log = join(dir, "output.log");
        const seen: string[] = [];
        const write = process.stdout.write.bind(process.stdout);
        process.stdout.write = ((chunk: string | Uint8Array): boolean => {
            seen.push(Buffer.from(chunk).toString());
            return true;
        }) as typeof process.stdout.write;
        let result: TeeResult;
        try {
            result = await runTee(
                [
                    "sh",
                    "-c",
                    `echo ${quote(`"api_key": "${FAKE.apiKey}"`)}; echo ordinary; printf '%s' ${quote(`Authorization: Bearer ${FAKE.bearer}`)}; exit 5`,
                ],
                log,
            );
        } finally {
            process.stdout.write = write;
        }
        expect(result.code).toBe(5);
        const expected = `"api_key": "${mask("secret-field")}"\nordinary\nAuthorization: Bearer ${mask("authorization-header")}`;
        expect(readFileSync(log, "utf8")).toBe(expected);
        expect(seen.join("")).toBe(expected);
    });
});
