import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stamp } from "../src/core/util.ts";
import {
    type Launchctl,
    type LaunchctlOptions,
    type Sandbox,
    sandbox,
    withCrontab,
    withLaunchctl,
    withSystemd,
} from "./helpers.ts";
import { calls, deliver, lead, once } from "./lead-stub.ts";

const linux = { TOLI_PLATFORM: "linux", TOLI_DRY_RUN: "0" };

/** A headless lead turn in progress: this test process, as the turn record's pid. Returns the record's path. */
function liveTurn(box: Sandbox): string {
    mkdirSync(join(box.root, "state", "lead"), { recursive: true });
    const state = join(box.root, "state", "lead", "state.json");
    writeFileSync(state, JSON.stringify({ turns: 3, pid: process.pid, ompPid: null }));
    return state;
}

function restartRequest(box: Sandbox): unknown {
    const file = join(box.root, "state", "lead", "restart.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
}

describe("lead install", () => {
    test("launchd (dry run): a kept-alive agent running `lead run`, touching nothing", () => {
        const box = sandbox();
        const output = box.ok(["lead", "install"], {
            env: { TOLI_PLATFORM: "darwin", TOLI_LAUNCH_AGENTS_DIR: box.root },
        });
        expect(output).toContain("<string>com.toli.lead</string>");
        expect(output).toContain("<key>KeepAlive</key>\n    <true/>");
        expect(output).toContain("<key>RunAtLoad</key>\n    <true/>");
        expect(output).toContain("<string>Interactive</string>");
        expect(output).toContain(
            `<string>${join(box.root, "bin", "toli")}</string>\n        <string>lead</string>\n        <string>run</string>`,
        );
        expect(output).toContain(`<string>${join(box.root, "logs", "lead.log")}</string>`);
        expect(existsSync(join(box.root, "com.toli.lead.plist"))).toBe(false);
    });

    test("systemd: a Restart=always user service, enabled and (re)started; reinstall is safe", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        box.ok(["lead", "install"], { env: systemd.env });
        box.ok(["lead", "install"], { env: systemd.env });
        const unit = readFileSync(join(systemd.units, "toli-lead.service"), "utf8");
        expect(unit).toContain("Type=simple");
        expect(unit).toContain("Restart=always");
        expect(unit).toContain("RestartSec=10");
        expect(unit).toContain("WantedBy=default.target");
        expect(unit).toContain(`${join(box.root, "bin", "toli")} lead run\n`);
        expect(systemd.calls()).toContain("--user enable toli-lead.service");
        expect(systemd.calls()).toContain("--user restart toli-lead.service");
        expect(JSON.parse(box.ok(["lead", "status", "--json"], { env: systemd.env }))).toMatchObject({
            scheduler: "systemd",
            installed: true,
            running: true,
        });
        box.ok(["lead", "uninstall"], { env: systemd.env });
        expect(existsSync(join(systemd.units, "toli-lead.service"))).toBe(false);
        expect(systemd.calls()).toContain("--user disable --now toli-lead.service");
    });

    test("systemd: stopping the unit ends `lead run` and everything in its cgroup, and the unit is loaded before the restart", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        box.ok(["lead", "install"], { env: systemd.env });
        // A stopped lead must never wake again: `KillMode=process` left a `lead run` in the cgroup after a stop.
        const unit = readFileSync(join(systemd.units, "toli-lead.service"), "utf8");
        expect(unit).toContain("KillMode=control-group\n");
        expect(unit).not.toContain("KillMode=process");
        const calls = systemd.calls();
        expect(calls.indexOf("--user daemon-reload")).toBeGreaterThan(-1);
        expect(calls.indexOf("--user daemon-reload")).toBeLessThan(calls.indexOf("--user restart toli-lead.service"));
    });

    test("systemd: `lead install` inside a headless lead turn reloads the unit but never restarts its own service", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        const output = box.ok(["lead", "install"], { env: { ...systemd.env, TOLI_LEAD_TURN: "headless" } });
        expect(output).toContain("never restarts its own service");
        expect(readFileSync(join(systemd.units, "toli-lead.service"), "utf8")).toContain("KillMode=control-group\n");
        const calls = systemd.calls();
        expect(calls).toContain("--user daemon-reload");
        expect(calls).toContain("--user enable toli-lead.service");
        expect(calls).not.toContain("--user restart toli-lead.service");
    });

    test("systemd: a running headless turn is drained, never killed: the restart waits for the loop to exit after it", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        liveTurn(box);
        const output = box.ok(["lead", "install"], { env: systemd.env });
        expect(output).toContain(`a headless lead turn (pid ${process.pid}) is running`);
        expect(output).toContain("restarts on the reloaded unit once that turn ends");
        const calls = systemd.calls();
        expect(calls).toContain("--user daemon-reload");
        expect(calls).not.toContain("--user restart toli-lead.service");
        expect(restartRequest(box)).toMatchObject({ exit: true, reason: "bin/toli lead install" });
    });

    test("systemd: install carries this shell's omp auth broker into a drop-in before the reload; uninstall removes it", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        const dropIn = join(systemd.units, "toli-lead.service.d", "70-omp-auth-broker.conf");
        // Another drop-in in the same directory is never touched.
        const other = join(systemd.units, "toli-lead.service.d", "80-other.conf");
        mkdirSync(join(systemd.units, "toli-lead.service.d"), { recursive: true });
        writeFileSync(other, "[Service]\nEnvironment=X=1\n");
        const env = { ...systemd.env, OMP_AUTH_BROKER_URL: "http://broker.example:8080", OMP_AUTH_BROKER_TOKEN: "tok" };
        box.ok(["lead", "install"], { env });
        expect(readFileSync(dropIn, "utf8")).toContain(
            "[Service]\nEnvironment=OMP_AUTH_BROKER_URL=http://broker.example:8080\nEnvironment=OMP_AUTH_BROKER_TOKEN=tok\n",
        );
        expect(statSync(dropIn).mode & 0o777).toBe(0o600);
        box.ok(["lead", "uninstall"], { env: systemd.env });
        expect(existsSync(dropIn)).toBe(false);
        expect(readFileSync(other, "utf8")).toBe("[Service]\nEnvironment=X=1\n");
    });

    test("crontab fallback: one tagged per-minute `lead run --once` line, kept once across reinstalls", () => {
        const box = sandbox();
        const file = withCrontab(box, "0 3 * * * /usr/bin/backup\n");
        box.ok(["lead", "install"], { env: linux });
        box.ok(["lead", "install"], { env: linux });
        const lines = readFileSync(file, "utf8").trimEnd().split("\n");
        expect(lines[0]).toBe("0 3 * * * /usr/bin/backup");
        const tagged = lines.filter((line) => line.includes("# toli lead"));
        expect(tagged).toHaveLength(1);
        const line = tagged[0] ?? "";
        expect(line.startsWith("* * * * * cd ")).toBe(true);
        expect(line).toContain(
            `${join(box.root, "bin", "toli")} lead run --once >> ${join(box.root, "logs", "lead.log")} 2>&1`,
        );
        expect(line.endsWith("# toli lead")).toBe(true);
        expect(box.ok(["lead", "uninstall"], { env: linux })).toBe("removed the toli lead crontab line");
        expect(readFileSync(file, "utf8")).toBe("0 3 * * * /usr/bin/backup\n");
    });
});

describe("lead install under launchd (a launchctl stub)", () => {
    const label = "com.toli.lead";
    const booted = (calls: string[]): string[] => calls.filter((call) => /^boot(out|strap) /.test(call));

    /** A launchd sandbox whose agents dir already holds `previous` as the lead plist, and (when `loaded`) the loaded agent. */
    function installed(
        options: LaunchctlOptions & { loaded?: boolean },
        previous: string | null,
    ): { box: Sandbox; env: Record<string, string>; plist: string; launchctl: Launchctl } {
        const box = sandbox();
        const launchctl = withLaunchctl(box, options);
        const agents = join(box.root, "agents");
        const plist = join(agents, `${label}.plist`);
        if (previous !== null) {
            mkdirSync(agents, { recursive: true });
            writeFileSync(plist, previous);
        }
        if (options.loaded !== false) launchctl.load(label);
        const env = { TOLI_PLATFORM: "darwin", TOLI_DRY_RUN: "0", TOLI_LAUNCH_AGENTS_DIR: agents };
        return { box, env, plist, launchctl };
    }

    test("a session launchd cannot bootstrap into is refused before the running agent is booted out", () => {
        const { box, env, plist, launchctl } = installed({ gui: false }, "previous plist\n");
        const result = box.toli(["lead", "install"], { env });
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("cannot load com.toli.lead from this session, and nothing was changed");
        expect(result.stderr).toContain("launchctl session: Background");
        expect(result.stderr).toContain("Terminal in the login session");
        expect(booted(launchctl.calls())).toEqual([]);
        expect(launchctl.loaded(label)).toBe(true);
        expect(readFileSync(plist, "utf8")).toBe("previous plist\n");
    });

    test("a changed plist is booted out and bootstrapped; an unchanged one is restarted in place", () => {
        const { box, env, plist, launchctl } = installed({}, "previous plist\n");
        expect(box.ok(["lead", "install"], { env })).toContain(`installed and loaded ${plist}`);
        expect(readFileSync(plist, "utf8")).toContain("<key>KeepAlive</key>");
        expect(booted(launchctl.calls()).map((call) => call.split(" ")[0])).toEqual(["bootout", "bootstrap"]);

        expect(box.ok(["lead", "install"], { env })).toContain("restarted it in place");
        const calls = launchctl.calls();
        expect(booted(calls)).toHaveLength(2);
        expect(calls.at(-1)).toMatch(/^kickstart -k gui\/\d+\/com\.toli\.lead$/);
        expect(launchctl.loaded(label)).toBe(true);
    });

    test("a running headless turn is waited out, never booted out or kicked, and a turn that outlasts the wait refuses", () => {
        const { box, env, launchctl } = installed({}, "previous plist\n");
        const state = liveTurn(box);
        const result = box.toli(["lead", "install"], { env: { ...env, TOLI_LEAD_DRAIN_MS: "300" } });
        expect(result.code).toBe(1);
        expect(result.stdout).toContain(`waiting for the headless lead turn (pid ${process.pid}) to end`);
        expect(result.stderr).toContain("was not restarted (that would kill it and its native jawans)");
        expect(booted(launchctl.calls())).toEqual([]);
        expect(launchctl.calls().some((call) => call.startsWith("kickstart"))).toBe(false);
        // The hold on new turns ends with the install.
        expect(restartRequest(box)).toBeNull();

        writeFileSync(state, JSON.stringify({ turns: 4, pid: null, ompPid: null }));
        expect(box.ok(["lead", "install"], { env })).toContain("installed and loaded");
        expect(booted(launchctl.calls()).map((call) => call.split(" ")[0])).toEqual(["bootout", "bootstrap"]);
    });

    test("a failed bootstrap of the new plist puts the previous agent back and reports the failure", () => {
        const { box, env, plist, launchctl } = installed({ rejects: "KeepAlive" }, "previous plist\n");
        const result = box.toli(["lead", "install"], { env });
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("Bootstrap failed: 5");
        expect(result.stderr).toContain("com.toli.lead is loaded again, unchanged");
        expect(readFileSync(plist, "utf8")).toBe("previous plist\n");
        expect(launchctl.loaded(label)).toBe(true);
        expect(booted(launchctl.calls()).map((call) => call.split(" ")[0])).toEqual([
            "bootout",
            "bootstrap",
            "bootstrap",
        ]);
    });

    test("when restoring the previous agent fails too, both errors are reported and the old plist is back on disk", () => {
        const { box, env, plist, launchctl } = installed({ rejects: "KeepAlive" }, "previous KeepAlive plist\n");
        const result = box.toli(["lead", "install"], { env });
        expect(result.code).toBe(1);
        expect(result.stderr.match(/Bootstrap failed: 5/g)).toHaveLength(2);
        expect(result.stderr).toContain("restoring the previous agent failed too");
        expect(result.stderr).toContain("com.toli.lead is now unloaded");
        expect(readFileSync(plist, "utf8")).toBe("previous KeepAlive plist\n");
        expect(launchctl.loaded(label)).toBe(false);
    });
});

describe("lead run drains for a restart", () => {
    test("a standing restart request starts no new turn, and the loop exits so its manager restarts it", () => {
        const setup = lead();
        const { box } = setup;
        deliver(box, "message from m2", "hello");
        // Asked after this service starts (`lead install` while the service ran a turn).
        mkdirSync(join(box.root, "state", "lead"), { recursive: true });
        const request = {
            requestedAt: "2999-01-01T00:00:00.000Z",
            reason: "bin/toli lead install",
            exit: true,
            until: null,
        };
        writeFileSync(join(box.root, "state", "lead", "restart.json"), JSON.stringify(request));
        const result = box.toli(["lead", "run"], { env: { TOLI_LEAD_POLL_MS: "100" }, timeoutMs: 20_000 });
        expect(result.code).toBe(0);
        expect(calls(setup)).toHaveLength(0);
        expect(readFileSync(join(box.root, "logs", "lead.log"), "utf8")).toContain(
            "a restart was asked for (bin/toli lead install): exiting after the turn so the service restarts",
        );
        expect(restartRequest(box)).toBeNull();
        // The service its manager starts next is that restart: it takes the wake.
        once(box);
        expect(calls(setup)).toHaveLength(1);
    }, 30_000);

    test("a lead lock that times out under load is logged and retried next pass, never crashing the service", () => {
        const setup = lead();
        const { box } = setup;
        mkdirSync(join(box.root, "state", "lead"), { recursive: true });
        writeFileSync(
            join(box.root, "state", "lead", "restart.json"),
            JSON.stringify({ requestedAt: "2999-01-01T00:00:00.000Z", reason: "test", exit: true, until: null }),
        );
        // A live holder keeps the lead lock (fresh, so never stale) past three 10s lock waits (the start, a turn
        // claim, a restart check), then releases it so the standing restart ends the loop cleanly. Detached, so it is
        // reaped when it exits while this test blocks on the service.
        const lock = join(box.root, "state", "lead.lock");
        const hold = `echo $$ > '${lock}'; for i in $(seq 32); do touch '${lock}'; sleep 1; done; rm -f '${lock}'`;
        const spawned = Bun.spawnSync(["sh", "-c", 'sh -c "$1" >/dev/null 2>&1 & echo $!', "sh", hold]);
        const holder = Number(spawned.stdout.toString().trim());
        try {
            while (!existsSync(lock)) Bun.sleepSync(10);
            const result = box.toli(["lead", "run"], { env: { TOLI_LEAD_POLL_MS: "100" }, timeoutMs: 60_000 });
            const log = readFileSync(join(box.root, "logs", "lead.log"), "utf8");
            expect(result.code).toBe(0);
            expect(log).toContain("restart check failed: timed out waiting for lock");
            expect(log).toContain("a restart was asked for (test)");
        } finally {
            try {
                process.kill(holder);
            } catch {
                // Already exited after releasing the lock.
            }
        }
    }, 70_000);
});

describe("lead status and attach", () => {
    test("status --json reports the service, conversation, last headless turn and pending wake", () => {
        const setup = lead();
        const { box, sessions } = setup;
        const env = { TOLI_SCHEDULER: "crontab" };
        expect(JSON.parse(box.ok(["lead", "status", "--json"], { env }))).toEqual({
            scheduler: "crontab",
            installed: false,
            running: false,
            detail: "no crontab line",
            lacksNoEnvFile: false,
            interactivePid: null,
            sessionFile: null,
            lastHeadlessTurnAt: null,
            lastHeadlessExit: null,
            headlessTurns: 0,
            headlessPausedBy: null,
            lastAckAt: null,
            lastActivityAt: null,
            turnPid: null,
            pendingWake: false,
            silent: null,
        });
        deliver(box, "message from m2", "hello");
        once(box);
        const status = JSON.parse(box.ok(["lead", "status", "--json"], { env })) as Record<string, unknown>;
        expect(status).toMatchObject({
            sessionFile: join(sessions, "conversation.jsonl"),
            lastHeadlessExit: 0,
            headlessTurns: 1,
            turnPid: null,
            pendingWake: false,
        });
        expect(typeof status.lastHeadlessTurnAt).toBe("string");
        expect(status.lastActivityAt).toBe(status.lastHeadlessTurnAt);
    });

    test("an interactive ack after the last headless turn is the lead's last activity", () => {
        const { box } = lead();
        const env = { TOLI_SCHEDULER: "crontab" };
        deliver(box, "message from m2", "hello");
        once(box);
        const turnAt = (JSON.parse(box.ok(["lead", "status", "--json"], { env })) as Record<string, unknown>)
            .lastHeadlessTurnAt as string;
        // A live session runs no headless turn; what it leaves is its acknowledgement of what it read.
        const later = new Date(Date.parse(turnAt) + 60_000);
        box.ok(["inbox", "ack", "--through", stamp(later)]);
        const status = JSON.parse(box.ok(["lead", "status", "--json"], { env })) as Record<string, unknown>;
        expect(status).toMatchObject({
            headlessTurns: 1,
            lastHeadlessTurnAt: turnAt,
            lastAckAt: later.toISOString(),
            lastActivityAt: later.toISOString(),
        });
        const text = box.ok(["lead", "status"], { env });
        expect(text).toContain(`last headless turn: ${turnAt}, exit 0 (1 headless turn)\n`);
        expect(text).toContain(`last ack: ${later.toISOString()}\n`);
        expect(text).toContain(`last activity: ${later.toISOString()}\n`);
    });

    test("attach refuses a second interactive lead and points to talk", () => {
        const { box } = lead();
        writeFileSync(
            join(box.root, "state", "session.json"),
            JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
        );
        const result = box.toli(["lead", "attach"]);
        expect(result.code).toBe(1);
        expect(result.stdout).toContain(`the lead is already open in a terminal (pid ${process.pid})`);
        expect(result.stdout).toContain('bin/toli talk m1 "<words>"');
        expect(JSON.parse(box.ok(["lead", "status", "--json"], { env: { TOLI_SCHEDULER: "crontab" } }))).toMatchObject({
            interactivePid: process.pid,
        });
    });

    test("doctor warns until the lead service is installed", () => {
        const { box } = lead();
        withCrontab(box, null);
        const env = { TOLI_SCHEDULER: "crontab", TOLI_DRY_RUN: "0" };
        const leadCheck = (): unknown =>
            (JSON.parse(box.toli(["doctor", "--json"], { env }).stdout) as { name: string }[]).find(
                (check) => check.name === "lead",
            );
        expect(leadCheck()).toEqual({
            level: "warn",
            name: "lead",
            detail: "crontab lead service not installed: run bin/toli lead install",
        });
        box.ok(["lead", "install"], { env });
        expect(leadCheck()).toEqual({
            level: "ok",
            name: "lead",
            detail: "crontab lead service installed and running",
        });
    });
});
