// A Sardar whose wakes go unread because its session is stuck (docs/sardars.md "A Sardar that stops taking its
// wakes"): its omp blocked inside a tool call such as `wait` (wakes it took queue behind the call as follow-ups), or
// sitting at its prompt with no turn started for the wakes that arrived. The extension records what the session is
// doing (src/harness/lead-activity.ts); `lead status`, the silent-lead alert and doctor name that cause, with the
// unread count and the oldest one's age. Fake session, activity and inbox fixtures; no omp or tmux.
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type LeadActivity, LeadActivityTracker, readLeadActivity } from "../src/harness/lead-activity.ts";
import type { Check } from "../src/setup/doctor.ts";
import { idleSessionCheck } from "../src/setup/machine-checks.ts";
import { inbox, pair } from "./delegate-fixture.ts";
import { type Sandbox, sandbox } from "./helpers.ts";

// Each test runs real `bin/toli` processes (lead status, inbox, doctor): one bun start under load can use up Bun's 5 s
// default.
setDefaultTimeout(60_000);

const T0 = "2026-11-11T08:32:00.000Z";
const at = (minutes: number): string => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
const crontab = { TOLI_SCHEDULER: "crontab" };

const saved = { root: process.env.TOLI_ROOT, now: process.env.TOLI_NOW };
afterEach(() => {
    for (const [name, value] of [
        ["TOLI_ROOT", saved.root],
        ["TOLI_NOW", saved.now],
    ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
});

/** The registered session (this test's pid) and the one activity record there is, `pid`'s (default: the session's). */
function attach(box: Sandbox, activity: Omit<LeadActivity, "pid"> & { pid?: number }): void {
    writeFileSync(join(box.root, "state", "session.json"), JSON.stringify({ pid: process.pid, startedAt: T0 }));
    const dir = join(box.root, "state", "lead", "activity");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const record = { pid: process.pid, ...activity } satisfies LeadActivity;
    writeFileSync(join(dir, `${record.pid}.json`), JSON.stringify(record));
}

function add(box: Sandbox, title: string, minutes: number): void {
    box.ok(["inbox", "add", "--from", "m1", "--title", title], { stdin: title, now: at(minutes) });
}

/** The session's extension takes its wakes, as its tick does even while a tool call runs. */
function take(box: Sandbox, minutes: number): void {
    box.ok(["wake", "--json", "--pid", String(process.pid)], { now: at(minutes) });
}

type Status = { silent: Record<string, unknown> | null };

function silent(box: Sandbox, now: string): Record<string, unknown> | null {
    const status = JSON.parse(box.ok(["lead", "status", "--json"], { now, env: crontab })) as Status;
    return status.silent;
}

function alerts(box: Sandbox): string[] {
    return inbox(box)
        .map((item) => item.title)
        .filter((title) => title.startsWith("Sardar on "));
}

function doctorAt(box: Sandbox, now: string): Check | null {
    process.env.TOLI_ROOT = box.root;
    process.env.TOLI_NOW = now;
    return idleSessionCheck();
}

function worker(): { m1: Sandbox; m2: Sandbox } {
    const { m1, m2 } = pair();
    m2.ok(["init", "--name", "m2", "--role", "worker", "--coordinator-ssh", "host1", "--coordinator-root", m1.root]);
    return { m1, m2 };
}

describe("a Sardar blocked in a wait while its wakes arrive", () => {
    test("lead status, the coordinator alert and doctor name the wait, the unread count and the oldest age", () => {
        const { m1, m2 } = worker();
        attach(m2, { state: "tool", tool: "wait", since: at(2) });
        add(m2, "chase", 5);
        add(m2, "push ask", 8);
        // Its extension took them (they wait as follow-ups behind the wait), so it is not silent the old way.
        take(m2, 9);

        m2.ok(["job", "tick"], { now: at(20) });
        expect(silent(m2, at(20))).toBeNull();
        expect(alerts(m1)).toEqual([]);
        expect(doctorAt(m2, at(20))).toBeNull();

        m2.ok(["job", "tick"], { now: at(30) });
        expect(silent(m2, at(30))).toMatchObject({
            pid: process.pid,
            waiting: 2,
            waitingSince: "2026-11-11T08-37-00-000Z",
            minutes: 25,
            stall: { state: "tool", tool: "wait", since: at(2) },
            alertedTo: "m1",
            alertedAt: at(30),
        });
        const cause = `pid ${process.pid} is blocked in a \`wait\` tool call since ${at(2)} (2 wakes unread, the oldest 25 min old, since 2026-11-11T08-37-00-000Z)`;
        expect(m2.ok(["lead", "status"], { now: at(30), env: crontab })).toContain(
            `silent: interactive session ${cause}; m1 alerted at ${at(30)}`,
        );
        expect(alerts(m1)).toEqual(["Sardar on m2 silent 25 min, 2 wakes pending"]);
        const [item] = inbox(m1).filter((entry) => entry.title.startsWith("Sardar on "));
        const body = readFileSync(item?.path ?? "", "utf8");
        expect(body).toContain(`blocked in a \`wait\` tool call since ${at(2)}`);
        expect(body).toContain("end that turn");

        const check = doctorAt(m2, at(30));
        expect(check).toMatchObject({ level: "warn", name: "lead-session" });
        expect(check?.detail).toContain(`interactive session ${cause}`);
        expect(check?.detail).toContain("end that turn");

        // A wake taken later in the same wait is the same episode: no second alert.
        add(m2, "again", 32);
        take(m2, 33);
        m2.ok(["job", "tick"], { now: at(40) });
        expect(alerts(m1)).toHaveLength(1);
        expect(silent(m2, at(40))).toMatchObject({ waiting: 3, minutes: 35 });

        // The wait ends and a turn reads them: the episode is over.
        attach(m2, { state: "turn", tool: null, since: at(41) });
        m2.ok(["inbox", "ack", "--through", at(32).replace(/[:.]/g, "-")]);
        m2.ok(["job", "tick"], { now: at(42) });
        expect(silent(m2, at(42))).toBeNull();
        expect(doctorAt(m2, at(42))).toBeNull();
    });

    test("a session at its prompt whose wakes started no turn is named too", () => {
        const { m1 } = pair();
        attach(m1, { state: "idle", tool: null, since: at(1) });
        add(m1, "result", 3);
        take(m1, 4);
        expect(silent(m1, at(22))).toBeNull();
        expect(silent(m1, at(24))).toMatchObject({
            waiting: 1,
            minutes: 21,
            stall: { state: "idle", tool: null, since: at(1) },
        });
        expect(m1.ok(["lead", "status"], { now: at(24), env: crontab })).toContain(
            `silent: interactive session pid ${process.pid} has started no turn since ${at(1)} (1 wake unread, the oldest 21 min old, since 2026-11-11T08-35-00-000Z)`,
        );
        expect(doctorAt(m1, at(24))?.detail).toContain(`has started no turn since ${at(1)}`);
    });

    test("a busy turn, another pid's record, or wakes older than the wait name no stall", () => {
        const { m1 } = pair();
        attach(m1, { state: "turn", tool: null, since: at(1) });
        add(m1, "result", 3);
        take(m1, 4);
        expect(silent(m1, at(40))).toBeNull();

        attach(m1, { state: "tool", tool: "wait", since: at(1), pid: process.pid + 1_000_000 });
        expect(silent(m1, at(40))).toBeNull();

        // The wake arrived and was handed over before the wait began: the wait did not keep it unread.
        attach(m1, { state: "tool", tool: "wait", since: at(10) });
        expect(silent(m1, at(40))).toBeNull();
    });
});

describe("the lead activity record", () => {
    test("is one per omp, names the longest-running tool call, then the turn, then the prompt", () => {
        const box = sandbox();
        const dir = join(box.root, "state", "lead", "activity");
        mkdirSync(dir, { recursive: true });
        const live = { pid: process.ppid, state: "turn", tool: null, since: at(0) } satisfies LeadActivity;
        writeFileSync(join(dir, `${process.ppid}.json`), JSON.stringify(live));
        writeFileSync(join(dir, "999999999.json"), JSON.stringify({ ...live, pid: 999999999 }));
        const tracker = new LeadActivityTracker(box.root, 4242);
        const read = (): LeadActivity | null => readLeadActivity(box.root, 4242);
        tracker.opened(new Date(at(0)));
        expect(read()).toEqual({ pid: 4242, state: "idle", tool: null, since: at(0) });
        // Another live omp's record stays; a gone one's is dropped.
        expect(readLeadActivity(box.root, process.ppid)).toEqual(live);
        expect(readLeadActivity(box.root, 999999999)).toBeNull();
        tracker.turnStarted(new Date(at(1)));
        expect(read()).toEqual({ pid: 4242, state: "turn", tool: null, since: at(1) });
        tracker.toolStarted("a", "wait", new Date(at(2)));
        tracker.toolStarted("b", "bash", new Date(at(3)));
        expect(read()).toEqual({ pid: 4242, state: "tool", tool: "wait", since: at(2) });
        tracker.toolEnded("a", new Date(at(4)));
        expect(read()).toEqual({ pid: 4242, state: "tool", tool: "bash", since: at(3) });
        tracker.toolEnded("b", new Date(at(5)));
        expect(read()).toEqual({ pid: 4242, state: "turn", tool: null, since: at(5) });
        tracker.idle(new Date(at(6)));
        expect(read()).toEqual({ pid: 4242, state: "idle", tool: null, since: at(6) });
        expect(readLeadActivity(box.root, 4243)).toBeNull();
    });
});
