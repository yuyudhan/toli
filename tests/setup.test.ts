import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pendingIds, type SetupItem, setupChecklist } from "../src/setup/checklist.ts";
import { liveProbe, type SetupProbe } from "../src/setup/probe.ts";
import { noticeText, readMarker, takeSetupNotice } from "../src/setup/setup.ts";
import { type Sandbox, sandbox } from "./helpers.ts";

const saved = process.env.TOLI_ROOT;

/** A machine with nothing installed: no git, no harness CLI, no scheduler tick, hooks path unset. */
const bareProbe: SetupProbe = {
    which: () => null,
    harness: () => ({ ready: null, detail: "none on PATH", loggedOut: [] }),
    scheduler: () => ({
        scheduler: "launchd",
        installed: false,
        loaded: false,
        otherBin: null,
        missingBun: null,
        cronLeftover: false,
    }),
    hooksPath: () => null,
    leadService: () => ({ installed: false, running: false, detail: "no crontab line" }),
    netbird: () => ({ state: "absent", detail: "netbird is not on PATH" }),
};

/** Everything outside TOLI_ROOT in place. */
const readyProbe: SetupProbe = {
    which: (tool) => `/usr/bin/${tool}`,
    harness: () => ({ ready: "omp", detail: "omp installed", loggedOut: [] }),
    scheduler: () => ({
        scheduler: "launchd",
        installed: true,
        loaded: true,
        otherBin: null,
        missingBun: null,
        cronLeftover: false,
    }),
    hooksPath: () => ".githooks",
    leadService: () => ({ installed: true, running: true, detail: "toli-lead.service" }),
    netbird: () => ({ state: "connected", detail: "management connected" }),
};

function status(items: SetupItem[]): Record<string, string> {
    return Object.fromEntries(items.map((item) => [item.id, item.status]));
}

let box: Sandbox;

beforeEach(() => {
    box = sandbox();
    // A fresh clone of toli carries .githooks; nothing else the checklist looks at exists yet.
    mkdirSync(join(box.root, ".githooks"));
    process.env.TOLI_ROOT = box.root;
});

afterEach(() => {
    if (saved === undefined) delete process.env.TOLI_ROOT;
    else process.env.TOLI_ROOT = saved;
});

describe("setup checklist", () => {
    test("a crontab tick left beside the launchd or systemd tick keeps the scheduler step open", () => {
        const probe: SetupProbe = {
            ...readyProbe,
            scheduler: () => ({
                scheduler: "systemd",
                installed: true,
                loaded: true,
                otherBin: null,
                missingBun: null,
                cronLeftover: true,
            }),
        };
        const item = setupChecklist(probe).find((entry) => entry.id === "scheduler");
        expect(item?.status).toBe("missing");
        expect(item?.detail).toContain("leftover crontab tick line");
        expect(item?.fix).toBe("bin/toli schedule install");
    });

    test("a tick whose bun no longer exists keeps the scheduler step open", () => {
        const probe: SetupProbe = {
            ...readyProbe,
            scheduler: () => ({
                scheduler: "crontab",
                installed: true,
                loaded: true,
                otherBin: null,
                missingBun: "/tmp/bun-node-0-1a2b/bun",
                cronLeftover: false,
            }),
        };
        const item = setupChecklist(probe).find((entry) => entry.id === "scheduler");
        expect(item?.status).toBe("missing");
        expect(item?.detail).toContain("/tmp/bun-node-0-1a2b/bun, which no longer exists");
        expect(item?.fix).toBe("bin/toli schedule install");
    });

    test("a fresh clone has every required step missing; persona, fleet and NetBird are optional", () => {
        const items = setupChecklist(bareProbe);
        expect(status(items)).toEqual({
            tools: "missing",
            machine: "missing",
            persona: "optional",
            "first-name": "missing",
            "harness-sync": "missing",
            "harness-cli": "missing",
            scheduler: "missing",
            "lead-service": "missing",
            local: "missing",
            "git-hooks": "missing",
            fleet: "optional",
            "peer-identity": "missing",
            netbird: "optional",
            project: "missing",
        });
        for (const item of items.filter((entry) => entry.status !== "done")) expect(item.fix).not.toBe("");
        const machine = items.find((item) => item.id === "machine");
        expect(machine?.who).toBe("user");
        expect(machine?.fix).toContain("bin/toli init --name <machine> --role coordinator");
        expect(items.find((item) => item.id === "local")?.who).toBe("lead-command");
        expect(items.find((item) => item.id === "scheduler")?.fix).toBe("bin/toli schedule install");
        const lead = items.find((item) => item.id === "lead-service");
        expect(lead).toMatchObject({ who: "jawan", detail: "not installed (no crontab line)" });
        expect(lead?.fix).toContain("bin/toli lead install");
        const identity = items.find((item) => item.id === "peer-identity");
        expect(identity).toMatchObject({ who: "lead-command", fix: "bin/toli peer init" });
    });

    test("NetBird installed but logged out asks the user to log in; connected is done; a stopped lead is missing", () => {
        const loggedOut = setupChecklist({
            ...bareProbe,
            netbird: () => ({ state: "logged-out", detail: "Daemon status: NeedsLogin" }),
        }).find((item) => item.id === "netbird");
        expect(loggedOut).toMatchObject({ status: "missing", who: "user", detail: "Daemon status: NeedsLogin" });
        expect(loggedOut?.fix).toContain("netbird up");
        const connected = setupChecklist(readyProbe).find((item) => item.id === "netbird");
        expect(connected).toMatchObject({ status: "done", detail: "management connected" });
        const stopped = setupChecklist({
            ...readyProbe,
            leadService: () => ({ installed: true, running: false, detail: "toli-lead.service" }),
        }).find((item) => item.id === "lead-service");
        expect(stopped).toMatchObject({ status: "missing", detail: "installed but not running (toli-lead.service)" });
    });

    test("init closes the machine and local steps; the probes and a project close the rest", () => {
        const before = pendingIds(setupChecklist(bareProbe));
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const after = pendingIds(setupChecklist(bareProbe));
        expect(after.length).toBeLessThan(before.length);
        expect(after).not.toContain("machine");
        expect(after).not.toContain("local");

        box.ok(["harness", "sync"]);
        box.ok(["setup", "first-name", "Robin"]);
        expect(pendingIds(setupChecklist(readyProbe))).toContain("peer-identity");
        box.ok(["peer", "init"]);
        mkdirSync(join(box.root, "data"), { recursive: true });
        writeFileSync(
            join(box.root, "data", "projects.json"),
            JSON.stringify({ projects: [{ name: "app", url: "git@example.com:app.git", mode: "commit" }] }),
        );
        expect(pendingIds(setupChecklist(readyProbe))).toEqual([]);
    });

    test("the user's first name is one remaining step until recorded, by name or as none", () => {
        const missing = setupChecklist(bareProbe).find((item) => item.id === "first-name");
        expect(missing?.status).toBe("missing");
        expect(missing?.who).toBe("user");
        expect(missing?.fix).toContain("Question: what is your first name?");
        expect(missing?.fix).toContain("bin/toli setup first-name <name>");
        // An install whose persona predates the field keeps every other name and only gains the step.
        mkdirSync(join(box.root, "config"), { recursive: true });
        writeFileSync(join(box.root, "config", "persona.json"), JSON.stringify({ user: "Boss" }));
        expect(setupChecklist(bareProbe).find((item) => item.id === "persona")?.status).toBe("done");
        expect(pendingIds(setupChecklist(bareProbe))).toContain("first-name");
        expect(box.ok(["digest"])).toContain('Names: the user is "Boss", the lead');

        expect(box.ok(["setup", "first-name", " Robin "])).toBe(
            'recorded: the user is addressed as "Robin Boss" (config/persona.json userFirstName)',
        );
        expect(JSON.parse(readFileSync(join(box.root, "config", "persona.json"), "utf8"))).toEqual({
            user: "Boss",
            userFirstName: "Robin",
        });
        const named = setupChecklist(bareProbe).find((item) => item.id === "first-name");
        expect(named?.status).toBe("done");
        expect(named?.detail).toBe('addressed as "Robin Boss"');
        expect(box.ok(["digest"])).toContain('Names: the user is "Robin Boss" (first name Robin, title Boss)');

        expect(box.toli(["setup", "first-name", "R2-D2"]).stderr).toContain('"userFirstName" must be a first name');
        expect(JSON.parse(readFileSync(join(box.root, "config", "persona.json"), "utf8")).userFirstName).toBe("Robin");

        expect(box.ok(["setup", "first-name", "--none"])).toBe(
            'recorded: no person at this machine; the user is addressed as "Boss"',
        );
        const none = setupChecklist(bareProbe).find((item) => item.id === "first-name");
        expect(none?.status).toBe("done");
        expect(none?.detail).toBe('no person at this machine (addressed as "Boss")');
        expect(box.toli(["setup", "first-name"]).code).not.toBe(0);
        expect(box.toli(["setup", "first-name", "Robin", "--none"]).code).not.toBe(0);
    });

    test("a logged-out harness asks the user to log in; a worker without a coordinator is missing", () => {
        const loggedOut = setupChecklist({
            ...bareProbe,
            harness: () => ({ ready: null, detail: "logged out", loggedOut: ["claude"] }),
        }).find((item) => item.id === "harness-cli");
        expect(loggedOut?.who).toBe("user");
        expect(loggedOut?.fix).toContain("claude auth login");

        mkdirSync(join(box.root, "config"), { recursive: true });
        writeFileSync(join(box.root, "config", "machine.json"), JSON.stringify({ name: "w1", role: "worker" }));
        expect(status(setupChecklist(bareProbe)).fleet).toBe("missing");
    });

    test("re-running init keeps the harness and capacity settings", () => {
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const file = join(box.root, "config", "machine.json");
        const machine = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
        writeFileSync(file, JSON.stringify({ ...machine, harness: { jawan: "claude" }, capacity: { maxRuns: 2 } }));
        box.ok(["init", "--name", "m2", "--role", "coordinator"]);
        expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
            name: "m2",
            role: "coordinator",
            harness: { jawan: "claude" },
            capacity: { maxRuns: 2 },
        });
    });

    test("a tick installed for another toli checkout is not this checkout's tick", () => {
        const savedEnv = { PATH: process.env.PATH, TOLI_PLATFORM: process.env.TOLI_PLATFORM };
        const crontab = (root: string) =>
            box.stub("crontab", `echo "* * * * * cd ${root} && bun ${root}/bin/toli job tick # toli tick"`);
        try {
            process.env.PATH = `${box.stubs}:${savedEnv.PATH ?? ""}`;
            process.env.TOLI_PLATFORM = "linux";
            crontab("/srv/other-toli");
            const other = setupChecklist({ ...readyProbe, scheduler: liveProbe().scheduler }).find(
                (item) => item.id === "scheduler",
            );
            expect(other?.status).toBe("missing");
            expect(other?.who).toBe("user");
            expect(other?.detail).toBe("crontab tick runs /srv/other-toli/bin/toli, not this checkout");
            crontab(box.root);
            expect(liveProbe().scheduler()).toMatchObject({
                scheduler: "crontab",
                installed: true,
                loaded: true,
                otherBin: null,
            });
        } finally {
            process.env.PATH = savedEnv.PATH;
            if (savedEnv.TOLI_PLATFORM === undefined) delete process.env.TOLI_PLATFORM;
            else process.env.TOLI_PLATFORM = savedEnv.TOLI_PLATFORM;
        }
    });
});

describe("told-once notice", () => {
    function itemsMissing(ids: string[]): SetupItem[] {
        return setupChecklist(readyProbe).map((item) =>
            ids.includes(item.id) ? { ...item, status: "missing" } : { ...item, status: "done" },
        );
    }

    test("first run shows, a repeat is silent, a finished step stays silent, a new missing step shows again", () => {
        expect(takeSetupNotice(itemsMissing(["machine", "project"]))).toBe(noticeText(2));
        expect(noticeText(2)).toBe('Setup: 2 steps remain - say "set up toli" (bin/toli setup status lists them)');
        expect(readMarker()?.pending).toEqual(["machine", "project"]);
        expect(takeSetupNotice(itemsMissing(["machine", "project"]))).toBeNull();
        expect(takeSetupNotice(itemsMissing(["project"]))).toBeNull();
        expect(readMarker()?.pending).toEqual(["project"]);
        expect(takeSetupNotice(itemsMissing(["project", "scheduler"]))).toBe(noticeText(2));
        expect(takeSetupNotice(itemsMissing(["project", "scheduler"]))).toBeNull();
        // A step that was finished and then goes missing again is new.
        expect(takeSetupNotice(itemsMissing(["machine", "project", "scheduler"]))).toBe(noticeText(3));
    });

    test("nothing missing never shows", () => {
        expect(takeSetupNotice(itemsMissing([]))).toBeNull();
        expect(readMarker()?.pending).toEqual([]);
        expect(takeSetupNotice(itemsMissing(["scheduler"]))).toBe(noticeText(1));
        expect(noticeText(1)).toStartWith("Setup: 1 step remains");
    });

    test("snooze silences the notice until something new is missing", () => {
        box.ok(["setup", "snooze"]);
        expect(readMarker()?.snoozed).toBe(true);
        expect(box.ok(["setup", "notice"])).toBe("");
        expect(box.ok(["digest"])).not.toMatch(/^Setup:/m);
        // The snoozed set lacks a step that now goes missing: told again.
        const marker = readMarker();
        if (marker === null) throw new Error("no marker after snooze");
        writeFileSync(
            join(box.root, "state", "setup-shown.json"),
            JSON.stringify({ ...marker, pending: marker.pending.filter((id) => id !== "machine") }),
        );
        expect(box.ok(["setup", "notice"])).toStartWith("Setup: ");
    });
});

describe("setup CLI", () => {
    test("digest shows the setup line once on a fresh clone; status always shows the full state", () => {
        expect(existsSync(join(box.root, "config", "machine.json"))).toBe(false);
        const first = box.ok(["digest"]);
        expect(first).toContain("machine (unnamed) (not initialized)");
        expect(first).toMatch(/^Setup: \d+ steps remain - say "set up toli"/m);
        expect(box.ok(["digest"])).not.toMatch(/^Setup:/m);
        const text = box.ok(["setup", "status"]);
        expect(text).toContain("missing  machine - Machine config");
        expect(text).toContain("user: Question: what should this machine be called");
        const json = JSON.parse(box.ok(["setup", "status", "--json"])) as { remaining: number; items: SetupItem[] };
        expect(json.items.map((item) => item.id)).toEqual([
            "tools",
            "machine",
            "persona",
            "first-name",
            "harness-sync",
            "harness-cli",
            "scheduler",
            "lead-service",
            "local",
            "git-hooks",
            "fleet",
            "peer-identity",
            "netbird",
            "project",
        ]);
        expect(json.remaining).toBeGreaterThan(0);
    });

    test("the Claude Code SessionStart hook hands the notice to the lead once", () => {
        const input = JSON.stringify({ cwd: box.root, hook_event_name: "SessionStart" });
        // The lead's calls clear the jawan markers themselves: this test may itself run inside a jawan or gate agent.
        const lead = { TOLI_ROLE: "", NO_MISTAKES_GATE: "" };
        // A jawan never takes the notice, so the lead still gets it afterwards.
        expect(box.ok(["hook", "claude-session-start"], { stdin: input, env: { ...lead, TOLI_ROLE: "jawan" } })).toBe(
            "",
        );
        expect(readMarker()).toBeNull();
        const first = JSON.parse(box.ok(["hook", "claude-session-start"], { stdin: input, env: lead })) as {
            hookSpecificOutput: { hookEventName: string; additionalContext: string };
        };
        expect(first.hookSpecificOutput.hookEventName).toBe("SessionStart");
        expect(first.hookSpecificOutput.additionalContext).toContain('say "set up toli"');
        expect(box.ok(["hook", "claude-session-start"], { stdin: input, env: lead })).toBe("");
    });

    test("seed-local creates local/ without touching existing files", () => {
        mkdirSync(join(box.root, "local"), { recursive: true });
        writeFileSync(join(box.root, "local", "helpers.json"), '{"helpers": [{"name": "keep"}]}');
        box.ok(["setup", "seed-local"]);
        expect(readFileSync(join(box.root, "local", "helpers.json"), "utf8")).toContain("keep");
        expect(existsSync(join(box.root, "local", "README.md"))).toBe(true);
        expect(status(setupChecklist(bareProbe)).local).toBe("done");
    });
});
