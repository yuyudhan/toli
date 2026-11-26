// Shared by tests/scrub.test.ts and tests/scrub-safety.test.ts: a finished run whose logs hold fake secrets.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Sandbox } from "./helpers.ts";
import { brief, coordinator, type Run, spawnJson, waitFor } from "./jawan-fixture.ts";
import { FAKE, PEM } from "./redact-fixture.ts";

export const LEAK = `${JSON.stringify([{ user: "ana", password: FAKE.password }])}\nAuthorization: Bearer ${FAKE.bearer}\n${PEM}\n`;
export const ESCAPED_LEAK = JSON.stringify({ type: "toolResult", text: `{"api_key": "${FAKE.apiKey}"}` });

export const SECRETS = [FAKE.password, FAKE.bearer, FAKE.pemBody.slice(0, 32), FAKE.apiKey];

export type Finished = { box: Sandbox; run: Run; session: string };

/** A finished run whose log and session log hold secrets (as runs from before redaction do). */
export async function finishedRun(): Promise<Finished> {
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
