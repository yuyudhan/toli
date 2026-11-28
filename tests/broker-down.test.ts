// T3820: omp's auth broker down (docs/sardars.md "Auth broker down"). An omp that stops at startup with `Auth broker at
// <host:port> unreachable` is classed broker-down in the lead service's headless turns, scheduled job runs and spawn
// runs: not a finished or dead run, retried after the shared backoff (30 s, doubling, at most 10 min). The tick posts
// one "broker down" inbox item per outage; the first omp run that gets past startup ends the outage.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brokerDownLine } from "../src/harness/broker.ts";
import { inbox } from "./delegate-fixture.ts";
import { type Sandbox, sandbox } from "./helpers.ts";
import { calls, lead } from "./lead-stub.ts";

const BROKER_ERROR = "Error: Auth broker at 127.0.0.1:18765 unreachable";
const T0 = "2026-11-28T07:00:00.000Z";
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();

type Outage = { since: string; failures: number; retryAt: string; error: string; alertedAt: string | null };

function outage(box: Sandbox): Outage | null {
    const file = join(box.root, "state", "broker-down.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Outage) : null;
}

function brokerAlerts(box: Sandbox): string[] {
    return inbox(box)
        .map((item) => item.title)
        .filter((title) => title.startsWith("broker down on "));
}

describe("the broker-down classifier", () => {
    test("matches omp's error at the end of a failed run, never a clean exit or earlier output", () => {
        expect(brokerDownLine(`Warning: MCP server "rea" failed to connect\n${BROKER_ERROR}\n`, 1)).toBe(BROKER_ERROR);
        expect(brokerDownLine(`${BROKER_ERROR}\n`, null)).toBe(BROKER_ERROR);
        expect(brokerDownLine(`${BROKER_ERROR}\n`, 0)).toBeNull();
        expect(brokerDownLine(`${BROKER_ERROR}\none\ntwo\nthree\nfour\nfive\n`, 1)).toBeNull();
        expect(brokerDownLine("Error: 429 rate_limit_error\n", 1)).toBeNull();
    });
});

describe("a headless lead turn whose omp cannot reach its auth broker", () => {
    test("is not counted, keeps its wake, and is retried only after the backoff", () => {
        const setup = lead();
        const { box } = setup;
        const pending = join(box.root, "state", "lead", "pending.md");
        const state = (): unknown => JSON.parse(readFileSync(join(box.root, "state", "lead", "state.json"), "utf8"));
        const once = (seconds: number): void => {
            box.ok(["lead", "run", "--once"], { now: at(seconds) });
        };
        writeFileSync(join(box.root, ".broker"), "");
        box.ok(["inbox", "add", "--from", "m2", "--title", "message from m2"], { stdin: "merge body", now: at(-60) });

        once(0);
        expect(calls(setup)).toHaveLength(1);
        expect(readFileSync(pending, "utf8")).toContain("merge body");
        expect(state()).toMatchObject({ turns: 0, lastExit: null });
        expect(outage(box)).toMatchObject({ failures: 1, since: T0, retryAt: at(30), error: BROKER_ERROR });
        expect(readFileSync(join(box.root, "logs", "lead.log"), "utf8")).toContain(
            `lead turn 1 not run: auth broker unreachable 1 time in a row since ${T0} (${BROKER_ERROR}); next try in 30 s; its wake stays in ${pending}`,
        );

        // Within the backoff no omp starts, however often the service passes.
        once(10);
        once(29);
        expect(calls(setup)).toHaveLength(1);

        once(31);
        expect(calls(setup)).toHaveLength(2);
        expect(outage(box)).toMatchObject({ failures: 2, retryAt: at(91) });

        rmSync(join(box.root, ".broker"));
        once(90);
        expect(calls(setup)).toHaveLength(2);
        once(92);
        expect(calls(setup)).toHaveLength(3);
        expect(calls(setup)[2]).toContain("merge body");
        expect(state()).toMatchObject({ turns: 1, lastExit: 0 });
        expect(existsSync(pending)).toBe(false);
        expect(outage(box)).toBeNull();
    });
});

describe("a scheduled job whose omp cannot reach its auth broker", () => {
    function brokerBox(): Sandbox {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        // Every 30 minutes: the windows fall on the same UTC instants in any whole- or half-hour local zone.
        box.ok(["job", "add", "nightly", "--cron", "*/30 * * * *", "--prompt", "merge", "--shape", "ship"], {
            now: "2026-11-28T06:50:00Z",
        });
        box.stub(
            "omp",
            [
                `echo call >> "${join(box.root, "omp-calls")}"`,
                `if [ -e "${join(box.root, "omp-ok")}" ]; then echo "merged"; exit 0; fi`,
                `echo '${BROKER_ERROR}' >&2`,
                "exit 1",
            ].join("\n"),
        );
        return box;
    }

    const ompCalls = (box: Sandbox): number => {
        const file = join(box.root, "omp-calls");
        return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n").length : 0;
    };
    const statuses = (box: Sandbox): string[] =>
        (JSON.parse(box.ok(["job", "results", "--json"])) as { status: string }[]).map((result) => result.status);
    const tick = (box: Sandbox, seconds: number): void => {
        box.ok(["job", "tick"], { now: at(seconds) });
    };

    test("records no run, stays due and retries after the backoff; the tick alerts once per outage", () => {
        const box = brokerBox();
        tick(box, 10);
        expect(ompCalls(box)).toBe(1);
        expect(statuses(box)).toEqual([]);
        const jobState = JSON.parse(readFileSync(join(box.root, "state", "jobs.json"), "utf8")) as {
            jobs: Record<string, { running?: unknown; lastRun?: string }>;
        };
        expect(jobState.jobs.nightly?.running).toBeUndefined();
        expect(jobState.jobs.nightly?.lastRun).toBeUndefined();
        expect(outage(box)).toMatchObject({ failures: 1, retryAt: at(40), alertedAt: null });
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).toContain(
            "not run: auth broker unreachable 1 time in a row",
        );

        // Within the backoff the job waits; the tick posts the outage's one alert.
        tick(box, 20);
        expect(ompCalls(box)).toBe(1);
        expect(brokerAlerts(box)).toEqual(["broker down on m1"]);

        // Still due after the backoff: tried again, still down, backed off longer, and never alerted twice.
        tick(box, 50);
        expect(ompCalls(box)).toBe(2);
        expect(outage(box)).toMatchObject({ failures: 2, retryAt: at(110) });
        tick(box, 80);
        tick(box, 100);
        expect(ompCalls(box)).toBe(2);
        expect(brokerAlerts(box)).toHaveLength(1);
        expect(statuses(box)).toEqual([]);

        // The broker is back: the run goes through, the outage ends.
        writeFileSync(join(box.root, "omp-ok"), "");
        tick(box, 120);
        expect(ompCalls(box)).toBe(3);
        expect(statuses(box)).toEqual(["ok"]);
        expect(outage(box)).toBeNull();
        tick(box, 180);
        expect(brokerAlerts(box)).toHaveLength(1);

        // A later outage is a new one and alerts again.
        rmSync(join(box.root, "omp-ok"));
        tick(box, 1810);
        expect(ompCalls(box)).toBe(4);
        expect(outage(box)).toMatchObject({ failures: 1 });
        tick(box, 1820);
        expect(brokerAlerts(box)).toEqual(["broker down on m1", "broker down on m1"]);
    });
});

type Run = { id: string; status: string; error: string | null; inbox: string | null; logPath: string };

describe("a spawned jawan whose omp cannot reach its auth broker", () => {
    test("is started again in the same run after the backoff, never failed or resumed", async () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const machinePath = join(box.root, "config", "machine.json");
        const machine = JSON.parse(readFileSync(machinePath, "utf8"));
        // The short run minute below would make the default stall a few seconds: keep it out of the test.
        writeFileSync(
            machinePath,
            JSON.stringify({ ...machine, capacity: { ...machine.capacity, stallMinutes: 10_000 } }),
        );
        const counter = join(box.root, ".omp-count");
        box.stub(
            "omp",
            [
                "cat >/dev/null",
                `count=$(cat "${counter}" 2>/dev/null || echo 0); echo $((count + 1)) > "${counter}"`,
                `if [ "$count" -lt 2 ]; then echo '${BROKER_ERROR}' >&2; exit 1; fi`,
                'echo "the work is done and committed as abc123."',
            ].join("\n"),
        );
        const brief = join(box.root, "brief.md");
        writeFileSync(brief, "TOLI_BRIEF v1\nmerge\n");
        // 20 ms run minutes: the 30 s and 60 s backoffs take 10 ms and 20 ms.
        const started = JSON.parse(
            box.ok(["spawn", "--harness", "omp", "--cwd", box.root, "--brief", brief, "--json"], {
                env: { TOLI_RUN_MINUTE_MS: "20" },
            }),
        ) as Run;
        // The supervisor and harness are detached processes: polling their records in real time is the only signal.
        let runs: Run[] = [];
        for (let poll = 0; poll < 300; poll++) {
            runs = JSON.parse(box.ok(["runs", "--json"])) as Run[];
            if (runs.every((run) => run.inbox !== null)) break;
            await Bun.sleep(100);
        }
        expect(runs).toHaveLength(1);
        const [run] = runs;
        expect(run).toMatchObject({ id: started.id, status: "done", error: null });
        expect(readFileSync(counter, "utf8").trim()).toBe("3");
        const log = readFileSync(run?.logPath ?? "", "utf8");
        expect(log).toContain("[toli] auth broker unreachable 1 time in a row");
        expect(log).toContain("[toli] auth broker unreachable 2 times in a row");
        expect(log).toContain("the harness starts again then, not counted as a run");
        expect(log).toContain("the work is done and committed as abc123.");
        expect(outage(box)).toBeNull();
    });
});
