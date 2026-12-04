// doctor, `upgrade` and `setup status` check the lead service's exit status and the tick's age (T931): a lead service
// launchd keeps failing to start (exit 126, macOS folder protection) or a tick that stopped must not read as OK.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "../src/core/util.ts";
import { parseSystemctlShow, type Runner } from "../src/jobs/os-scheduler.ts";
import { leadHealthCheck, parseLaunchctlPrint, tickAgeCheck } from "../src/setup/service-health.ts";
import { type Sandbox, sandbox, withCrontab } from "./helpers.ts";

/** `launchctl print gui/<uid>/com.toli.lead` of a lead launchd keeps failing to start (folder protection). */
const LAUNCHCTL_EXIT_126 = `gui/501/com.toli.lead = {
\tactive count = 0
\tpath = /Users/user/Library/LaunchAgents/com.toli.lead.plist
\ttype = LaunchAgent
\tstate = spawn scheduled

\tprogram = /opt/homebrew/bin/bun
\targuments = {
\t\t/opt/homebrew/bin/bun
\t\t/Users/user/Documents/toli/bin/toli
\t\tlead
\t\trun
\t}

\tstdout path = /Users/user/Documents/toli/logs/lead.log
\tstderr path = /Users/user/Documents/toli/logs/lead.log
\truns = 412
\tlast exit code = 126: Operation not permitted
\tspawn type = interactive (4)
\tjetsam priority = 40
}
`;

const LAUNCHCTL_RUNNING = `gui/501/com.toli.lead = {
\tactive count = 1
\tstate = running
\tprogram = /opt/homebrew/bin/bun
\truns = 1
\tpid = 4242
\tlast exit code = (never exited)
}
`;

const SYSTEMCTL_FAILED = "ActiveState=failed\nSubState=failed\nResult=exit-code\nExecMainStatus=203\n";
const SYSTEMCTL_RUNNING = "ActiveState=active\nSubState=running\nResult=success\nExecMainStatus=0\n";
/** `systemctl --user show toli-tick.service` while one tick has run in it for hours without exiting (T703). */
const TICK_ACTIVATING = "ActiveState=activating\nMainPID=2406043\nExecMainStartTimestamp=Thu 2026-12-03 17:22:23 IST\n";
/** The same between ticks: the oneshot service is back to inactive, the timer starts the next one. */
const TICK_IDLE = "ActiveState=inactive\nMainPID=0\nExecMainStartTimestamp=Thu 2026-12-03 17:22:23 IST\n";
/** `launchctl print gui/<uid>/com.toli.tick` while one tick still runs: launchd starts no other meanwhile (T5170). */
const LAUNCHCTL_TICK_RUNNING = `gui/501/com.toli.tick = {
\tactive count = 1
\tstate = running
\tprogram = /opt/homebrew/bin/bun
\truns = 880
\tpid = 7310
\tlast exit code = 0
}
`;

/** A runner answering every command with `result`, recording what it was asked. */
function fake(result: Partial<RunResult>): { runner: Runner; calls: string[][] } {
    const calls: string[][] = [];
    return {
        calls,
        runner: (cmd) => {
            calls.push(cmd);
            return { code: 0, stdout: "", stderr: "", ...result };
        },
    };
}

describe("probe parsers", () => {
    test("launchctl print: the job's state and last exit code (a number, or null before any exit)", () => {
        expect(parseLaunchctlPrint(LAUNCHCTL_EXIT_126)).toEqual({ state: "spawn scheduled", lastExit: 126, pid: null });
        expect(parseLaunchctlPrint(LAUNCHCTL_RUNNING)).toEqual({ state: "running", lastExit: null, pid: 4242 });
        expect(parseLaunchctlPrint("")).toEqual({ state: null, lastExit: null, pid: null });
    });

    test("systemctl show: active and sub state, result, main exit status, main pid and when it started", () => {
        expect(parseSystemctlShow(SYSTEMCTL_FAILED)).toEqual({
            activeState: "failed",
            subState: "failed",
            result: "exit-code",
            execMainStatus: 203,
            mainPid: null,
            startedAt: null,
        });
        expect(parseSystemctlShow(TICK_ACTIVATING)).toMatchObject({
            activeState: "activating",
            mainPid: 2406043,
            startedAt: "Thu 2026-12-03 17:22:23 IST",
        });
        expect(parseSystemctlShow("")).toEqual({
            activeState: null,
            subState: null,
            result: null,
            execMainStatus: null,
            mainPid: null,
            startedAt: null,
        });
    });
});

describe("leadHealthCheck", () => {
    const launchd = { scheduler: "launchd" as const, installed: true, detail: "/agents/com.toli.lead.plist" };
    const systemd = { scheduler: "systemd" as const, installed: true, detail: "/units/toli-lead.service" };

    test("launchd exit 126: fails, naming macOS folder protection and the Full Disk Access fix", () => {
        const { runner, calls } = fake({ stdout: LAUNCHCTL_EXIT_126 });
        const check = leadHealthCheck(launchd, runner);
        expect(calls).toEqual([["launchctl", "print", expect.stringMatching(/\/com\.toli\.lead$/)]]);
        expect(check?.level).toBe("fail");
        expect(check?.name).toBe("lead");
        expect(check?.detail).toContain("not running (spawn scheduled), last exit code 126");
        expect(check?.detail).toContain("macOS folder protection");
        expect(check?.detail).toContain("Full Disk Access");
        expect(check?.detail).toContain("bin/toli lead install");
    });

    test("launchd: installed but not loaded fails; running is ok", () => {
        expect(leadHealthCheck(launchd, fake({ code: 113, stderr: "Could not find service" }).runner)).toEqual({
            level: "fail",
            name: "lead",
            detail: "launchd lead service installed (/agents/com.toli.lead.plist) but not loaded: run bin/toli lead install",
        });
        expect(leadHealthCheck(launchd, fake({ stdout: LAUNCHCTL_RUNNING }).runner)).toEqual({
            level: "ok",
            name: "lead",
            detail: "launchd lead service installed and running",
        });
    });

    test("launchd: running again after a non-zero exit warns, without failing doctor", () => {
        const check = leadHealthCheck(launchd, fake({ stdout: "state = running\nlast exit code = 1\n" }).runner);
        expect(check?.level).toBe("warn");
        expect(check?.detail).toContain("running, but its last run exited 1");
    });

    test("systemd: a failed unit fails with its result and exit status; a running one is ok", () => {
        const { runner, calls } = fake({ stdout: SYSTEMCTL_FAILED });
        const check = leadHealthCheck(systemd, runner);
        expect(calls).toEqual([
            [
                "systemctl",
                "--user",
                "show",
                "toli-lead.service",
                "--property=ActiveState,SubState,Result,ExecMainStatus",
            ],
        ]);
        expect(check?.level).toBe("fail");
        expect(check?.detail).toContain("not running (failed/failed), result exit-code, exit status 203");
        expect(check?.detail).toContain("systemctl --user restart toli-lead.service");
        expect(leadHealthCheck(systemd, fake({ stdout: SYSTEMCTL_RUNNING }).runner)).toEqual({
            level: "ok",
            name: "lead",
            detail: "systemd lead service installed and running",
        });
    });

    test("no lead service installed, or a crontab one: nothing to probe, no alarm", () => {
        const { runner, calls } = fake({ stdout: LAUNCHCTL_EXIT_126 });
        expect(leadHealthCheck({ ...launchd, installed: false }, runner)).toBeNull();
        expect(leadHealthCheck({ ...systemd, installed: false }, runner)).toBeNull();
        expect(leadHealthCheck({ scheduler: "crontab", installed: true, detail: "crontab line present" }, runner)).toBe(
            null,
        );
        expect(calls).toEqual([]);
    });
});

describe("tickAgeCheck", () => {
    const at = new Date("2026-03-04T10:00:00Z");
    const crontab = { scheduler: "crontab" as const, installed: true };

    test("a tick within the threshold is ok; past it fails with the age and the fix", () => {
        expect(tickAgeCheck(crontab, "2026-03-04T09:55:00.000Z", at, 10, fake({}).runner)).toEqual({
            level: "ok",
            name: "tick",
            detail: "last tick 2026-03-04T09:55:00.000Z (5 min ago)",
        });
        const stale = tickAgeCheck(crontab, "2026-03-03T10:00:00.000Z", at, 10, fake({}).runner);
        expect(stale?.level).toBe("fail");
        expect(stale?.detail).toContain("last tick 2026-03-03T10:00:00.000Z, 1440 min ago (over tick.staleMinutes 10)");
        expect(stale?.detail).toContain("bin/toli schedule install");
    });

    test("launchd: a stale tick whose job last exited 126 names folder protection and Full Disk Access", () => {
        const { runner, calls } = fake({ stdout: LAUNCHCTL_EXIT_126 });
        const stale = tickAgeCheck(
            { scheduler: "launchd", installed: true },
            "2026-03-03T10:00:00.000Z",
            at,
            10,
            runner,
        );
        expect(calls).toEqual([["launchctl", "print", expect.stringMatching(/\/com\.toli\.tick$/)]]);
        expect(stale?.level).toBe("fail");
        expect(stale?.detail).toContain("last exit code 126");
        expect(stale?.detail).toContain("Full Disk Access");
    });

    test("launchd: a stale tick still running names its pid and the command that ends it", () => {
        const launchd = { scheduler: "launchd" as const, installed: true };
        const { runner } = fake({ stdout: LAUNCHCTL_TICK_RUNNING });
        const stuck = tickAgeCheck(launchd, "2026-03-04T05:30:00.000Z", at, 10, runner);
        expect(stuck?.level).toBe("fail");
        expect(stuck?.detail).toMatch(
            new RegExp(
                "^last tick 2026-03-04T05:30:00.000Z, 270 min ago \\(over tick.staleMinutes 10\\): launchd is still " +
                    "running the tick com\\.toli\\.tick started, pid 7310, and starts no other tick until that one " +
                    "exits: if logs/tick.log shows it waits on no job run, it is hung, and launchctl kill SIGTERM " +
                    "gui/\\d+/com\\.toli\\.tick ends it \\(launchd starts a fresh tick within a minute\\)$",
            ),
        );
    });

    test("systemd: a stale tick still running in its service names that tick and the command that ends it", () => {
        const systemd = { scheduler: "systemd" as const, installed: true };
        const { runner, calls } = fake({ stdout: TICK_ACTIVATING });
        const stuck = tickAgeCheck(systemd, "2026-03-04T05:30:00.000Z", at, 10, runner);
        expect(calls).toEqual([
            [
                "systemctl",
                "--user",
                "show",
                "toli-tick.service",
                "--property=ActiveState,MainPID,ExecMainStartTimestamp",
            ],
        ]);
        expect(stuck?.level).toBe("fail");
        expect(stuck?.detail).toBe(
            "last tick 2026-03-04T05:30:00.000Z, 270 min ago (over tick.staleMinutes 10): toli-tick.service is still " +
                "running the tick it started at Thu 2026-12-03 17:22:23 IST, pid 2406043, and its timer starts no other " +
                "tick until that one exits: if logs/tick.log shows it waits on no job run, it is hung, and systemctl " +
                "--user stop toli-tick.service ends it (the timer starts a fresh tick within a minute)",
        );
        // No tick running in the service: the scheduler itself stopped, and reinstalling is the fix.
        const idle = tickAgeCheck(systemd, "2026-03-04T05:30:00.000Z", at, 10, fake({ stdout: TICK_IDLE }).runner);
        expect(idle?.detail).toContain(
            "the scheduler stopped starting it; see logs/tick.log, then run bin/toli schedule install",
        );
        // A fresh tick probes nothing.
        const fresh = fake({ stdout: TICK_ACTIVATING });
        expect(tickAgeCheck(systemd, "2026-03-04T09:59:00.000Z", at, 10, fresh.runner)?.level).toBe("ok");
        expect(fresh.calls).toEqual([]);
    });

    test("no tick installed: nothing to check; installed but none recorded yet: a warning", () => {
        expect(tickAgeCheck({ ...crontab, installed: false }, null, at, 10, fake({}).runner)).toBeNull();
        const none = tickAgeCheck(crontab, null, at, 10, fake({}).runner);
        expect(none?.level).toBe("warn");
        expect(none?.detail).toContain("no tick recorded yet");
    });
});

describe("doctor, setup status and the tick record", () => {
    const tickLine = (box: Sandbox): string =>
        `* * * * * cd ${box.root} && bun ${join(box.root, "bin", "toli")} job tick # toli tick\n`;
    const crontabEnv = { TOLI_SCHEDULER: "crontab", TOLI_DRY_RUN: "0" };

    test("doctor fails on a launchd lead service that last exited 126 and passes once it runs", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const agents = join(box.root, "agents");
        mkdirSync(agents);
        writeFileSync(join(agents, "com.toli.lead.plist"), "<plist/>\n");
        const sample = join(box.root, ".launchctl-print");
        writeFileSync(sample, LAUNCHCTL_EXIT_126);
        box.stub("launchctl", `case "$1 $2" in "print gui/"*/com.toli.lead) cat "${sample}" ;; *) exit 113 ;; esac`);
        const env = { TOLI_PLATFORM: "darwin", TOLI_DRY_RUN: "0", TOLI_LAUNCH_AGENTS_DIR: agents };
        const failed = box.toli(["doctor"], { env });
        expect(failed.code).toBe(1);
        const line = failed.stdout.split("\n").find((entry) => entry.startsWith("fail lead "));
        expect(line).toContain("last exit code 126");
        expect(line).toContain("Full Disk Access");
        writeFileSync(sample, LAUNCHCTL_RUNNING);
        expect(box.toli(["doctor"], { env }).stdout).toContain("ok lead launchd lead service installed and running");
    });

    test("job tick records when it ran; doctor fails once that is older than tick.staleMinutes", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        withCrontab(box, tickLine(box));
        box.ok(["job", "tick"], { now: "2026-03-04T10:00:00Z", env: crontabEnv });
        const record = JSON.parse(readFileSync(join(box.root, "state", "tick-last.json"), "utf8")) as { at: string };
        expect(record.at).toBe("2026-03-04T10:00:00.000Z");
        const doctor = (now: string) => box.toli(["doctor"], { now, env: crontabEnv });
        expect(doctor("2026-03-04T10:05:00Z").stdout).toContain(
            "ok tick last tick 2026-03-04T10:00:00.000Z (5 min ago)",
        );
        const stale = doctor("2026-03-04T10:30:00Z");
        expect(stale.code).toBe(1);
        expect(stale.stdout).toContain(
            "fail tick last tick 2026-03-04T10:00:00.000Z, 30 min ago (over tick.staleMinutes 10)",
        );
        const machine = join(box.root, "config", "machine.json");
        const config = JSON.parse(readFileSync(machine, "utf8")) as Record<string, unknown>;
        writeFileSync(machine, JSON.stringify({ ...config, tick: { staleMinutes: 60 } }));
        expect(doctor("2026-03-04T10:30:00Z").stdout).toContain("ok tick last tick");
    });

    test("no lead service and no tick installed: no lead or tick alarm", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const output = box.toli(["doctor"], { env: crontabEnv }).stdout;
        expect(output).not.toMatch(/^fail (lead|tick) /m);
        expect(output).not.toMatch(/^\w+ tick /m);
    });

    test("setup status ends with the same checks as warnings", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        withCrontab(box, tickLine(box));
        mkdirSync(join(box.root, "state"), { recursive: true });
        writeFileSync(join(box.root, "state", "tick-last.json"), JSON.stringify({ at: "2026-03-04T10:00:00.000Z" }));
        const text = box.ok(["setup", "status"], { now: "2026-03-04T12:00:00Z", env: crontabEnv });
        expect(text.split("\n").at(-1)).toBe(
            "warn: tick: last tick 2026-03-04T10:00:00.000Z, 120 min ago (over tick.staleMinutes 10): the scheduler stopped starting it; see logs/tick.log, then run bin/toli schedule install",
        );
        expect(box.ok(["setup", "status"], { now: "2026-03-04T10:01:00Z", env: crontabEnv })).not.toContain(
            "warn: tick",
        );
    });
});
