// The job-health sweep (src/jobs/health.ts): overdue jobs with no run record, paused jobs with since-when and missing
// jobs with their reason, in doctor and the digest; plus each job's next run and zone in `job list`. Fake job state
// (config/jobs.json, state/jobs.json written directly) and a fake clock (TOLI_NOW).
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { nextCronFire, parseCron } from "../src/core/cron.ts";
import { type JobHealth, jobHealth } from "../src/jobs/health.ts";
import { jobHealthChecks } from "../src/setup/machine-checks.ts";
import { inProcess, type Sandbox, sandbox } from "./helpers.ts";

/**
 * A +05:30 zone with no daylight saving, so local times in the expectations are fixed. Not Asia/Kolkata: some ICU
 * builds report that one as its alias Asia/Calcutta, so the zone shown would differ from the one TZ names.
 */
const ZONE = "Asia/Colombo";
const ENV = { TZ: ZONE };
const ADDED = "2026-03-04T10:00:30+05:30";

type Check = { level: string; name: string; detail: string };
type Listed = { name: string; nextRun: string | null; timeZone: string };
type ConfigJob = Record<string, unknown> & { pausedAt?: string };

function hourlyBox(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    box.ok(["job", "add", "hourly", "--cron", "0 * * * *", "--prompt", "check things"], { now: ADDED, env: ENV });
    return box;
}

/** Lines of the digest's job-health section, its header first. */
function healthSection(box: Sandbox, now: string): string[] {
    const lines = box.ok(["digest"], { now, env: ENV }).split("\n");
    const start = lines.findIndex((line) => line.startsWith("job health ("));
    if (start < 0) throw new Error(`no job health section in:\n${lines.join("\n")}`);
    const end = lines.indexOf("", start);
    return lines.slice(start, end < 0 ? undefined : end);
}

function checksAt(box: Sandbox, now: string): Check[] {
    let checks: Check[] = [];
    inProcess(
        box.root,
        () => {
            checks = jobHealthChecks();
        },
        { TOLI_NOW: now, ...ENV },
    );
    return checks;
}

function inProcessHealth(box: Sandbox, now: string): JobHealth {
    let health: JobHealth = { overdue: [], paused: [], missing: [] };
    inProcess(
        box.root,
        () => {
            health = jobHealth();
        },
        { TOLI_NOW: now, ...ENV },
    );
    return health;
}

function readConfigJobs(box: Sandbox): ConfigJob[] {
    const file: { jobs: ConfigJob[] } = JSON.parse(readFileSync(join(box.root, "config", "jobs.json"), "utf8"));
    return file.jobs;
}

function writeConfigJobs(box: Sandbox, jobs: ConfigJob[]): void {
    writeFileSync(join(box.root, "config", "jobs.json"), JSON.stringify({ jobs }));
}

function runOnce(box: Sandbox, name: string, now: string): void {
    const begun: { runId: string } = JSON.parse(
        box.ok(["job", "begin", name, "--via", "session", "--json"], { now, env: ENV }),
    );
    box.ok(["job", "finish", name, begun.runId], { stdin: "done", now, env: ENV });
}

describe("nextCronFire", () => {
    test("the first matching minute strictly after the given time", () => {
        expect(nextCronFire(parseCron("0 * * * *"), new Date("2026-03-04T10:00:30"))).toEqual(
            new Date("2026-03-04T11:00:00"),
        );
        expect(nextCronFire(parseCron("0 * * * *"), new Date("2026-03-04T10:59:59"))).toEqual(
            new Date("2026-03-04T11:00:00"),
        );
        expect(nextCronFire(parseCron("*/15 9-17 * * *"), new Date("2026-03-04T17:50:00"))).toEqual(
            new Date("2026-03-05T09:00:00"),
        );
    });

    test("day-of-week, day-of-month either-or, and a leap day a year out", () => {
        // 2026-03-04 is a Wednesday; the next Monday 09:00 is 2026-03-09.
        expect(nextCronFire(parseCron("0 9 * * 1"), new Date("2026-03-04T10:00:00"))).toEqual(
            new Date("2026-03-09T09:00:00"),
        );
        // Restricted day-of-month and day-of-week: either one fires (Friday the 6th before the 15th).
        expect(nextCronFire(parseCron("0 0 15 * 5"), new Date("2026-03-04T10:00:00"))).toEqual(
            new Date("2026-03-06T00:00:00"),
        );
        expect(nextCronFire(parseCron("0 0 29 2 *"), new Date("2027-03-01T00:00:00"))).toEqual(
            new Date("2028-02-29T00:00:00"),
        );
    });

    test("a schedule that never matches has no next run", () => {
        expect(nextCronFire(parseCron("0 0 31 2 *"), new Date("2026-03-04T10:00:00"))).toBeNull();
    });
});

describe("job list: next run and zone", () => {
    test("each job shows its next run in local time with the zone; paused and elsewhere jobs say so", () => {
        const box = hourlyBox();
        box.ok(["job", "add", "elsewhere", "--cron", "0 9 * * *", "--prompt", "x", "--machine", "m2"], {
            now: ADDED,
            env: ENV,
        });
        box.ok(["job", "add", "nightly", "--cron", "30 2 * * *", "--prompt", "x"], { now: ADDED, env: ENV });
        box.ok(["job", "pause", "nightly"], { now: "2026-03-04T10:10:00+05:30", env: ENV });

        const now = "2026-03-04T10:20:00+05:30";
        const lines = box.ok(["job", "list"], { now, env: ENV }).split("\n");
        const line = (name: string): string => lines.find((entry) => entry.startsWith(`${name}\t`)) ?? "";
        expect(line("hourly")).toContain(`next=2026-03-04 11:00 ${ZONE}`);
        expect(line("nightly")).toContain(`paused since 2026-03-04 10:10 ${ZONE}`);
        expect(line("nightly")).not.toContain("next=");
        expect(line("elsewhere")).toContain("next=on m2");

        const listed: Listed[] = JSON.parse(box.ok(["job", "list", "--json"], { now, env: ENV }));
        const hourly = listed.find((job) => job.name === "hourly");
        expect(hourly?.nextRun).toBe(new Date("2026-03-04T11:00:00+05:30").toISOString());
        expect(hourly?.timeZone).toBe(ZONE);
        expect(listed.find((job) => job.name === "nightly")?.nextRun).toBeNull();
    });

    test("an overdue next run is marked overdue; a run clears it", () => {
        const box = hourlyBox();
        const late = "2026-03-04T11:30:00+05:30";
        expect(box.ok(["job", "list"], { now: late, env: ENV })).toContain(`next=2026-03-04 11:00 ${ZONE} (overdue)`);
        runOnce(box, "hourly", late);
        expect(box.ok(["job", "list"], { now: "2026-03-04T11:35:00+05:30", env: ENV })).toContain(
            `next=2026-03-04 12:00 ${ZONE}\t`,
        );
    });
});

describe("job health sweep", () => {
    test("a job whose next run passed with no run record is overdue in the digest and doctor", () => {
        const box = hourlyBox();
        // Inside the grace after its window: the tick may simply not have reached it yet.
        const early = "2026-03-04T11:05:00+05:30";
        expect(healthSection(box, early)).toEqual(["job health (0):", "  all jobs on schedule"]);
        expect(checksAt(box, early).map((check) => [check.level, check.name])).toEqual([["ok", "jobs"]]);

        const late = "2026-03-04T11:20:00+05:30";
        expect(healthSection(box, late)).toEqual([
            "job health (1):",
            `  overdue hourly: due 2026-03-04 11:00 ${ZONE}, no run since it was added 2026-03-04 10:00 ${ZONE}`,
        ]);
        const checks = checksAt(box, late);
        expect(checks.map((check) => [check.level, check.name])).toEqual([
            ["warn", "jobs"],
            ["warn", "job-overdue"],
        ]);
        expect(checks[1]?.detail).toStartWith("hourly: due ");
        expect(checks[1]?.detail).toContain("no run since it was added");

        runOnce(box, "hourly", late);
        expect(healthSection(box, "2026-03-04T11:25:00+05:30")).toEqual(["job health (0):", "  all jobs on schedule"]);
        // The next window missed too: overdue again, naming the last run.
        expect(healthSection(box, "2026-03-04T12:30:00+05:30")[1]).toBe(
            `  overdue hourly: due 2026-03-04 12:00 ${ZONE}, no run since 2026-03-04 11:20 ${ZONE}`,
        );
    });

    test("a running job and a job pinned to another fleet machine are never overdue here", () => {
        const box = hourlyBox();
        box.ok(["job", "add", "elsewhere", "--cron", "0 * * * *", "--prompt", "x", "--machine", "m2"], {
            now: ADDED,
            env: ENV,
        });
        writeFileSync(
            join(box.root, "config", "fleet.json"),
            JSON.stringify({ machines: [{ name: "m2", ssh: "m2", root: "/r" }] }),
        );
        box.ok(["job", "begin", "hourly", "--via", "session"], { now: "2026-03-04T11:00:10+05:30", env: ENV });
        const health = inProcessHealth(box, "2026-03-04T12:30:00+05:30");
        expect(health.overdue).toEqual([]);
        expect(health.missing).toEqual([]);
    });

    test("paused jobs are listed with since-when, never overdue; one paused by hand says since is unknown", () => {
        const box = hourlyBox();
        box.ok(["job", "pause", "hourly"], { now: "2026-03-04T10:30:00+05:30", env: ENV });
        const late = "2026-03-04T13:00:00+05:30";
        expect(healthSection(box, late)).toEqual([
            "job health (1):",
            `  paused hourly: since 2026-03-04 10:30 ${ZONE}`,
        ]);
        const pausedAt = readConfigJobs(box)[0]?.pausedAt ?? "";
        expect(pausedAt).toBe(new Date("2026-03-04T10:30:00+05:30").toISOString());
        expect(checksAt(box, late).map((check) => [check.level, check.name, check.detail])).toEqual([
            ["ok", "jobs", "1 registered: 0 overdue, 1 paused, 0 missing"],
            ["ok", "job-paused", `hourly: since 2026-03-04 10:30 ${ZONE}`],
        ]);

        writeConfigJobs(
            box,
            readConfigJobs(box).map(({ pausedAt: _dropped, ...job }) => job),
        );
        expect(healthSection(box, late)[1]).toBe(
            "  paused hourly: since an unknown time (paused before toli recorded it)",
        );

        box.ok(["job", "resume", "hourly"], { now: late, env: ENV });
        expect(readConfigJobs(box)[0]).not.toHaveProperty("pausedAt");
    });

    test("missing jobs say why: dropped from the jobs file, removed, pinned nowhere, bad cron, unknown project", () => {
        const box = hourlyBox();
        const now = "2026-03-04T10:40:00+05:30";
        box.ok(["job", "add", "gone", "--cron", "0 * * * *", "--prompt", "x"], { now: ADDED, env: ENV });
        box.ok(["job", "remove", "gone"], { now: "2026-03-04T10:30:00+05:30", env: ENV });
        const created = new Date(ADDED).toISOString();
        const base = { prompt: "x", shape: "scout", enabled: true, createdAt: created };
        writeConfigJobs(box, [
            ...readConfigJobs(box),
            { ...base, name: "nowhere", cron: "0 * * * *", machine: "m9" },
            { ...base, name: "badcron", cron: "61 * * * *" },
            { ...base, name: "noproject", cron: "0 * * * *", project: "absent" },
        ]);
        const statePath = join(box.root, "state", "jobs.json");
        const state: { jobs: Record<string, unknown> } = JSON.parse(readFileSync(statePath, "utf8"));
        state.jobs.dropped = { lastRun: "2026-03-04T04:00:00.000Z", lastStatus: "ok" };
        writeFileSync(statePath, JSON.stringify(state));

        const health = inProcessHealth(box, now);
        expect(health.missing.map((entry) => entry.name).sort()).toEqual([
            "badcron",
            "dropped",
            "gone",
            "noproject",
            "nowhere",
        ]);
        const reasons = new Map(health.missing.map((entry) => [entry.name, entry.reason]));
        expect(reasons.get("dropped")).toContain("not in config/jobs.json");
        expect(reasons.get("dropped")).toContain("never removed with bin/toli job remove");
        expect(reasons.get("gone")).toStartWith("removed ");
        expect(reasons.get("gone")).toContain("with bin/toli job remove");
        expect(reasons.get("nowhere")).toContain('pinned to machine "m9"');
        expect(reasons.get("nowhere")).toContain("it runs nowhere");
        expect(reasons.get("badcron")).toContain('cron "61 * * * *" does not parse');
        expect(reasons.get("noproject")).toContain('project "absent" is not registered here');

        const checks = checksAt(box, now);
        expect(checks[0]).toMatchObject({ level: "warn", name: "jobs" });
        const missing = checks.filter((check) => check.name === "job-missing");
        expect(missing.map((check) => check.level).sort()).toEqual(["ok", "warn", "warn", "warn", "warn"]);
        expect(missing.find((check) => check.detail.startsWith("gone:"))?.level).toBe("ok");

        const section = healthSection(box, now);
        expect(section[0]).toBe("job health (5):");
        expect(section).toContain(`  missing gone: removed 2026-03-04 10:30 ${ZONE} with bin/toli job remove`);

        // A removal is shown for a week, then dropped from the sweep.
        expect(inProcessHealth(box, "2026-03-12T10:40:00+05:30").missing.map((entry) => entry.name)).not.toContain(
            "gone",
        );
        // Adding the name again clears the removal record.
        box.ok(["job", "add", "gone", "--cron", "0 * * * *", "--prompt", "x"], { now, env: ENV });
        expect(inProcessHealth(box, now).missing.map((entry) => entry.name)).not.toContain("gone");
    });

    test("doctor runs the sweep as its jobs section", () => {
        const box = hourlyBox();
        const run = box.toli(["doctor", "--json"], { now: "2026-03-04T11:20:00+05:30", env: ENV });
        const doctor: Check[] = JSON.parse(run.stdout);
        const jobs = doctor.filter((check) => check.name === "jobs" || check.name.startsWith("job-"));
        expect(jobs.map((check) => [check.level, check.name])).toEqual([
            ["warn", "jobs"],
            ["warn", "job-overdue"],
        ]);
        expect(jobs[1]?.detail).toBe(
            `hourly: due 2026-03-04 11:00 ${ZONE}, no run since it was added 2026-03-04 10:00 ${ZONE}`,
        );
    }, 60_000);
});
