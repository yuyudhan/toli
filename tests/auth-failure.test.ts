// T5046 (Ayush #6/#7): one expired login stopped jobs and the lead while all looked healthy. A job or jawan whose
// output says its sign-in failed is recorded failed (`failed: auth`, with the fix), one outage raises one result, and
// the lead pauses on a broken login as it does on a long rate limit (T5040), resuming once a turn gets through.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authFailure } from "../src/harness/auth-output.ts";
import { inbox } from "./delegate-fixture.ts";
import { type Sandbox, sandbox } from "./helpers.ts";
import { brief, coordinator, spawnJson, waitFor } from "./jawan-fixture.ts";
import { calls, lead } from "./lead-stub.ts";

// The jawan tests wait on a detached run (up to 10 s per waitFor); on a loaded machine that passes Bun's 5 s default.
setDefaultTimeout(30_000);

const NO_KEY = [
    "Error: No API key found for anthropic.",
    "Use /login, set an API key environment variable, or create ~/.omp/agent/models.yml",
].join("\n");
const TRACKER_EXPIRED =
    "Tracker sign-in expired: run `tracker login` to sign in again.\n- **Needs Robin:** sign in to Tracker.\n";
const MISSING_KEY_FIX = "set the anthropic API key in the login shell profile, or open `omp` and run `/login`";

describe("authFailure", () => {
    test("names the broken login and its fix from a failed run's tail or a clean run's opening lines", () => {
        expect(authFailure(`working\n${NO_KEY}\n`, 1)).toEqual({
            line: "Error: No API key found for anthropic.",
            fix: MISSING_KEY_FIX,
        });
        expect(authFailure(TRACKER_EXPIRED, 0)).toEqual({
            line: "Tracker sign-in expired: run `tracker login` to sign in again.",
            fix: "run `tracker login`",
        });
        expect(authFailure("Error: Kiro sign-in expired (HTTP 401); run /login kiro again", 1)?.fix).toBe(
            "open `omp` and run `/login kiro`",
        );
        expect(authFailure("ERROR: Tracker session token has expired. Run tracker login --scope ask.", 0)?.fix).toBe(
            "run `tracker login --scope ask`",
        );
    });

    test("a report that only mentions a login deep in its text, or omp's MCP warnings, is no broken login", () => {
        const report = ["ON TRACK: newest v1.2", "a", "b", "c", "Rotated the sign-in token that expired last week."];
        expect(authFailure(report.join("\n"), 0)).toBeNull();
        expect(
            authFailure('Warning: MCP server "atlassian" failed to connect: HTTP 401 Unauthorized\nboom', 1),
        ).toBeNull();
        expect(authFailure("Error: 429 rate_limit_error", 1)).toBeNull();
    });
});

type Recorded = { status: string; path: string; quiet: boolean };

const PROMPT = "Poll the tickets. The first line is 'ON TRACK: <n> tickets' when the poll worked.";

function jobBox(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    writeFileSync(join(box.root, "config", "persona.json"), JSON.stringify({ user: "Robin" }));
    box.ok(["job", "add", "poll", "--cron", "0 0 1 1 *", "--prompt", PROMPT]);
    return box;
}

/** One headless run of the job whose omp prints `stdout` and exits `code`. */
function run(box: Sandbox, stdout: string, code = 0): Recorded {
    const message = join(box.root, "final-message");
    writeFileSync(message, stdout);
    box.stub("omp", `cat "${message}"\nexit ${code}`);
    box.ok(["job", "run", "poll"]);
    const results = JSON.parse(box.ok(["job", "results", "--json"])) as Recorded[];
    const last = results.at(-1);
    if (last === undefined) throw new Error("no result recorded");
    return last;
}

function wake(box: Sandbox): string {
    // `wake --json` is toli's own output, its shape fixed by src/records/wake.ts.
    const woken: { message: string } = JSON.parse(box.ok(["wake", "--json"]));
    return woken.message;
}

describe("a job run whose sign-in failed", () => {
    test("is failed: auth with the fix, raised once per outage, and raised again after a run gets past it", () => {
        const box = jobBox();
        const first = run(box, TRACKER_EXPIRED);
        expect(first.status).toBe("failed: auth");
        expect(first.quiet).toBe(false);
        expect(readFileSync(first.path, "utf8")).toContain("- status: failed: auth\n- fix: run `tracker login`\n");
        const repeats = [run(box, TRACKER_EXPIRED), run(box, TRACKER_EXPIRED)];
        expect(repeats.map((result) => [result.status, result.quiet])).toEqual([
            ["failed: auth", true],
            ["failed: auth", true],
        ]);
        const woken = wake(box);
        expect(woken.match(/job poll \(failed: auth\)/g)).toHaveLength(1);
        expect(woken).toContain("- [needs you] job poll (failed: auth): Sign-in failed: Tracker sign-in expired");

        expect(run(box, "ON TRACK: 3 tickets\n").status).toBe("ok");
        const again = run(box, TRACKER_EXPIRED);
        expect([again.status, again.quiet]).toEqual(["failed: auth", false]);
    });

    test("a failed exit on omp's missing key is failed: auth, its fix from omp's own line", () => {
        const box = jobBox();
        const result = run(box, `${NO_KEY}\n`, 1);
        expect(result.status).toBe("failed: auth");
        expect(readFileSync(result.path, "utf8")).toContain(`- fix: ${MISSING_KEY_FIX}`);
    });
});

describe("a jawan run whose sign-in failed", () => {
    test("is failed, naming the broken login and its fix, even when the harness exits 0", async () => {
        const box = coordinator();
        box.stub("omp", "echo 'Blocked: Tracker sign-in expired, run `tracker login`.'");
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const done = await waitFor(box, started.id, (record) => record.inbox !== null);
        expect(done.status).toBe("failed");
        expect(readFileSync(done.inbox ?? "", "utf8")).toContain(
            "- status: failed (exit 0): auth: Blocked: Tracker sign-in expired, run `tracker login`.; fix: run `tracker login`",
        );
    });
});

const T0 = "2026-11-26T09:00:00.000Z";
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

describe("a headless lead turn that fails on a missing API key", () => {
    test("pauses the lead with one notice, probes once per 10 minutes, and resumes with the backlog once auth works", () => {
        const setup = lead();
        const { box } = setup;
        writeFileSync(join(box.root, ".limit"), `${NO_KEY}\n`);
        box.ok(["inbox", "add", "--from", "m2", "--title", "message from m2"], { stdin: "merge body", now: at(-60) });
        const once = (seconds: number): void => {
            box.ok(["lead", "run", "--once"], { now: at(seconds) });
        };
        const notices = (): string[] =>
            inbox(box)
                .map((item) => item.title)
                .filter((title) => title.startsWith("lead paused"));

        // Ayush's lead retried every ~31 s on "No API key": none of these passes starts omp again.
        for (const seconds of [0, 15, 31, 62, 300, 590]) once(seconds);
        expect(calls(setup)).toHaveLength(1);
        expect(notices()).toEqual(["lead paused: omp sign-in failed"]);
        const notice = inbox(box).find((item) => item.title === "lead paused: omp sign-in failed");
        expect(readFileSync(notice?.path ?? "", "utf8")).toContain(`Fix: ${MISSING_KEY_FIX}.`);

        // The probe after 10 minutes still fails: the same outage, no second notice, paused again.
        once(615);
        once(700);
        expect(calls(setup)).toHaveLength(2);
        expect(notices()).toHaveLength(1);

        rmSync(join(box.root, ".limit"));
        box.ok(["inbox", "add", "--from", "m2", "--title", "second from m2"], { stdin: "second body", now: at(800) });
        once(1230);
        expect(calls(setup)).toHaveLength(3);
        const resumed = calls(setup)[2] ?? "";
        expect(resumed).toContain("merge body");
        expect(resumed).toContain("second body");
        expect(existsSync(join(box.root, "state", "lead", "pending.md"))).toBe(false);

        // Auth works again: the next wake runs at once.
        box.ok(["inbox", "add", "--from", "m2", "--title", "third from m2"], { stdin: "third body", now: at(1240) });
        once(1245);
        expect(calls(setup)).toHaveLength(4);
    });
});
