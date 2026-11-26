// Units installed by toli v0.7.5 or earlier run bun without --no-env-file (src/core/bun-argv.ts), so the tick and the
// lead service keep loading toli's own `.env` into everything they start. `schedule status`, doctor and `upgrade`
// notice them; a reinstall (`bin/toli schedule install`, `bin/toli lead install`) writes the flag.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { NO_ENV_FILE } from "../src/core/bun-argv.ts";
import { unitLacksNoEnvFile } from "../src/jobs/unit-flag.ts";
import { type Sandbox, sandbox, withCrontab, withSystemd } from "./helpers.ts";
import { releaseInstall } from "./release-fixture.ts";

// Each test runs real `bin/toli` installs and status checks: one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

const BUN = "/usr/local/bin/bun";
const BIN = "/srv/toli/bin/toli";

/** The unit text v0.7.5 wrote (`git show v0.7.5:src/jobs/schedule.ts`, src/fleet/lead-service.ts): bun, then the bin. */
const V075 = {
    launchd: `<array>\n        <string>${BUN}</string>\n        <string>${BIN}</string>\n        <string>job</string>\n        <string>tick</string>\n    </array>\n`,
    systemd: `[Service]\nType=oneshot\nExecStart=${BUN} ${BIN} job tick\n`,
    crontab: `* * * * * cd /srv/toli && PATH=/usr/bin ${BUN} ${BIN} job tick >> /srv/toli/logs/cron.log 2>&1 # toli tick`,
} as const;

/** What the current code writes: the flag right after bun. */
const CURRENT = {
    launchd: V075.launchd.replace(`<string>${BIN}`, `<string>${NO_ENV_FILE}</string>\n        <string>${BIN}`),
    systemd: V075.systemd.replace(BIN, `${NO_ENV_FILE} ${BIN}`),
    crontab: V075.crontab.replace(BIN, `${NO_ENV_FILE} ${BIN}`),
} as const;

describe("unitLacksNoEnvFile", () => {
    for (const scheduler of ["launchd", "systemd", "crontab"] as const) {
        test(`${scheduler}: the v0.7.5 text lacks the flag, the current text has it`, () => {
            expect(unitLacksNoEnvFile(scheduler, V075[scheduler], BIN)).toBe(true);
            expect(unitLacksNoEnvFile(scheduler, CURRENT[scheduler], BIN)).toBe(false);
        });
    }

    test("no unit text, no complaint", () => {
        for (const scheduler of ["launchd", "systemd", "crontab"] as const)
            expect(unitLacksNoEnvFile(scheduler, "", BIN)).toBe(false);
    });

    test("a flag elsewhere in the text is not the flag right before the toli bin", () => {
        const text = `${V075.systemd}# ${NO_ENV_FILE}\n`;
        expect(unitLacksNoEnvFile("systemd", text, BIN)).toBe(true);
    });

    test("a unit that runs another checkout is judged by the flag it carries", () => {
        const other = "/srv/other/bin/toli";
        expect(unitLacksNoEnvFile("systemd", V075.systemd.replace(BIN, other), BIN)).toBe(true);
        expect(unitLacksNoEnvFile("systemd", CURRENT.systemd.replace(BIN, other), BIN)).toBe(false);
    });

    test("a bin path with spaces is quoted after the flag", () => {
        const spaced = "/srv/my toli/bin/toli";
        expect(unitLacksNoEnvFile("systemd", `ExecStart=${BUN} ${NO_ENV_FILE} "${spaced}" job tick`, spaced)).toBe(
            false,
        );
        expect(unitLacksNoEnvFile("systemd", `ExecStart=${BUN} "${spaced}" job tick`, spaced)).toBe(true);
        expect(unitLacksNoEnvFile("crontab", `x ${BUN} ${NO_ENV_FILE} '${spaced}' job tick # toli tick`, spaced)).toBe(
            false,
        );
        expect(unitLacksNoEnvFile("crontab", `x ${BUN} '${spaced}' job tick # toli tick`, spaced)).toBe(true);
    });
});

const TICK_WARNING = "bin/toli schedule install";
const LEAD_WARNING = "bin/toli lead install";

function binOf(box: Sandbox): string {
    return join(box.root, "bin", "toli");
}

type Check = { level: string; name: string; detail: string };

function doctor(box: Sandbox, env: Record<string, string>): Check[] {
    return JSON.parse(box.toli(["doctor", "--json"], { env }).stdout) as Check[];
}

function warnings(checks: Check[], needle: string): Check[] {
    return checks.filter((check) => check.level === "warn" && check.detail.includes(needle));
}

describe("a tick or lead unit from v0.7.5 on systemd", () => {
    test("schedule status, lead status and doctor name the reinstall command; a reinstall clears them", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const systemd = withSystemd(box);
        box.ok(["schedule", "install"], { env: systemd.env });
        box.ok(["lead", "install"], { env: systemd.env });
        expect(box.ok(["schedule", "status"], { env: systemd.env })).not.toContain(NO_ENV_FILE);
        expect(JSON.parse(box.ok(["schedule", "status", "--json"], { env: systemd.env }))).toMatchObject({
            lacksNoEnvFile: false,
        });
        expect(warnings(doctor(box, systemd.env), NO_ENV_FILE)).toEqual([]);

        const bin = binOf(box);
        const stale = (text: string): string => text.replace(`${NO_ENV_FILE} `, "");
        for (const unit of ["toli-tick.service", "toli-lead.service"]) {
            const file = join(systemd.units, unit);
            writeFileSync(file, stale(readFileSync(file, "utf8")));
            expect(readFileSync(file, "utf8")).toContain(bin);
        }

        const status = box.ok(["schedule", "status"], { env: systemd.env });
        expect(status).toContain(`warn: the tick runs bun without ${NO_ENV_FILE}`);
        expect(status).toContain(TICK_WARNING);
        expect(JSON.parse(box.ok(["schedule", "status", "--json"], { env: systemd.env }))).toMatchObject({
            lacksNoEnvFile: true,
        });
        expect(box.ok(["lead", "status"], { env: systemd.env })).toContain(
            `warn: the lead service runs bun without ${NO_ENV_FILE}`,
        );
        const checks = doctor(box, systemd.env);
        const flagged = warnings(checks, NO_ENV_FILE);
        expect(flagged.map((check) => check.name)).toEqual(["scheduler", "lead"]);
        expect(flagged[0]?.detail).toContain(TICK_WARNING);
        expect(flagged[1]?.detail).toContain(LEAD_WARNING);

        box.ok(["schedule", "install"], { env: systemd.env });
        box.ok(["lead", "install"], { env: systemd.env });
        expect(box.ok(["schedule", "status"], { env: systemd.env })).not.toContain("warn");
        expect(warnings(doctor(box, systemd.env), NO_ENV_FILE)).toEqual([]);
    });

    test("only the lead unit stale: only the lead warns", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const systemd = withSystemd(box);
        box.ok(["schedule", "install"], { env: systemd.env });
        mkdirSync(systemd.units, { recursive: true });
        writeFileSync(join(systemd.units, "toli-lead.service"), `[Service]\nExecStart=${BUN} ${binOf(box)} lead run\n`);
        expect(box.ok(["schedule", "status"], { env: systemd.env })).not.toContain("warn");
        expect(warnings(doctor(box, systemd.env), NO_ENV_FILE).map((check) => check.name)).toEqual(["lead"]);
    });

    test("nothing installed: nothing to warn about", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const systemd = withSystemd(box);
        expect(box.ok(["schedule", "status"], { env: systemd.env })).not.toContain(NO_ENV_FILE);
        expect(warnings(doctor(box, systemd.env), NO_ENV_FILE)).toEqual([]);
    });
});

describe("a tick or lead line from v0.7.5 in the crontab", () => {
    const linux = { TOLI_PLATFORM: "linux", TOLI_DRY_RUN: "0", TOLI_SCHEDULER: "crontab" };

    test("both are named; a reinstall of each clears its own warning", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const bin = binOf(box);
        const file = withCrontab(
            box,
            [
                "0 3 * * * /usr/bin/backup",
                `* * * * * cd ${box.root} && ${BUN} ${bin} job tick >> ${box.root}/logs/cron.log 2>&1 # toli tick`,
                `* * * * * cd ${box.root} && ${BUN} ${bin} lead run --once >> ${box.root}/logs/lead.log 2>&1 # toli lead`,
                "",
            ].join("\n"),
        );
        expect(box.ok(["schedule", "status"], { env: linux })).toContain(
            `warn: the tick runs bun without ${NO_ENV_FILE}`,
        );
        expect(box.ok(["lead", "status"], { env: linux })).toContain(LEAD_WARNING);
        expect(warnings(doctor(box, linux), NO_ENV_FILE).map((check) => check.name)).toEqual(["scheduler", "lead"]);

        box.ok(["schedule", "install"], { env: linux });
        expect(box.ok(["schedule", "status"], { env: linux })).not.toContain("warn");
        expect(warnings(doctor(box, linux), NO_ENV_FILE).map((check) => check.name)).toEqual(["lead"]);
        box.ok(["lead", "install"], { env: linux });
        expect(warnings(doctor(box, linux), NO_ENV_FILE)).toEqual([]);
        expect(readFileSync(file, "utf8")).toContain("0 3 * * * /usr/bin/backup");
    });
});

describe("a tick or lead plist from v0.7.5 on launchd", () => {
    test("both are named", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.stub("launchctl", "exit 0");
        const darwin = { TOLI_PLATFORM: "darwin", TOLI_DRY_RUN: "0", TOLI_LAUNCH_AGENTS_DIR: box.root };
        const bin = binOf(box);
        const old = (verb: string): string =>
            `<plist><array>\n<string>${BUN}</string>\n<string>${bin}</string>\n<string>${verb}</string>\n</array></plist>\n`;
        writeFileSync(join(box.root, "com.toli.tick.plist"), old("job"));
        writeFileSync(join(box.root, "com.toli.lead.plist"), old("lead"));
        expect(box.ok(["schedule", "status"], { env: darwin })).toContain(
            `warn: the tick runs bun without ${NO_ENV_FILE}`,
        );
        expect(warnings(doctor(box, darwin), NO_ENV_FILE).map((check) => check.name)).toEqual(["scheduler", "lead"]);
        rmSync(join(box.root, "com.toli.lead.plist"));
        writeFileSync(
            join(box.root, "com.toli.tick.plist"),
            old("job").replace(`<string>${bin}`, `<string>${NO_ENV_FILE}</string>\n<string>${bin}`),
        );
        expect(warnings(doctor(box, darwin), NO_ENV_FILE)).toEqual([]);
    });
});

describe("bin/toli upgrade with units from v0.7.5", () => {
    test("says which stale units it reinstalls, and reinstalls them", () => {
        const box = sandbox();
        releaseInstall(box, "v0.1.0");
        const systemd = withSystemd(box);
        const bin = binOf(box);
        mkdirSync(systemd.units, { recursive: true });
        writeFileSync(join(systemd.units, "toli-tick.service"), `[Service]\nExecStart=${BUN} ${bin} job tick\n`);
        writeFileSync(join(systemd.units, "toli-tick.timer"), "[Timer]\n");
        writeFileSync(join(systemd.units, "toli-lead.service"), `[Service]\nExecStart=${BUN} ${bin} lead run\n`);
        const output = box.ok(["upgrade"], { env: systemd.env });
        expect(output).toContain(`the tick unit runs bun without ${NO_ENV_FILE}`);
        expect(output).toContain(`the lead service unit runs bun without ${NO_ENV_FILE}`);
        const steps = output.split("\n").filter((line) => line.startsWith("bin/toli "));
        expect(steps.slice(-2)).toEqual(["bin/toli lead install", "bin/toli schedule install"]);
    });

    test("current units and a machine with no units get no such note", () => {
        const box = sandbox();
        releaseInstall(box, "v0.1.0");
        expect(box.ok(["upgrade"])).not.toContain(NO_ENV_FILE);
        const other = sandbox();
        releaseInstall(other, "v0.1.0");
        const systemd = withSystemd(other);
        other.ok(["schedule", "install"], { env: systemd.env });
        expect(other.ok(["upgrade"], { env: systemd.env })).not.toContain(`runs bun without ${NO_ENV_FILE}`);
    });
});
