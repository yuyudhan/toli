import { describe, expect, test } from "bun:test";
import { parseSections } from "../src/fleet/machine-script.ts";
import { inboxQuestion } from "../src/fleet/questions.ts";
import { findVersion, parseRelease, releaseScript } from "../src/fleet/releases.ts";
import { sayResult } from "../src/fleet/say.ts";
import { startResult, startScript } from "../src/fleet/start.ts";
import { ENV, fleet, remoteSnapshot, sshLog } from "./fleet-fixture.ts";
import { AT, stubFleetScripts } from "./fleet-scripts-fixture.ts";
import { type Sandbox, SSH_STUB_ARGS } from "./helpers.ts";

describe("fleet push", () => {
    test("lists every clone with ahead, ages, dirty files and the blocked report line", () => {
        const box = fleet(remoteSnapshot("m2"));
        stubFleetScripts(box);
        const output = box.ok(["fleet", "push"], { env: ENV, now: AT });
        const lines = output.split("\n");
        expect(lines[0]).toMatch(/^Machine +Project +Branch +Ahead +Origin tip +Oldest unpushed +Dirty +Blocked$/);
        expect(lines.find((line) => line.startsWith("m2 ") && line.includes("alpha"))).toMatch(
            /^m2 +alpha +nightly +3 +1 h +4 h +2 +yes$/,
        );
        expect(lines.find((line) => line.startsWith("m2 ") && line.includes("delta"))).toMatch(
            /^m2 +delta +main +0 +1 h +- +0$/,
        );
        expect(output).toContain("Blocked (newest report):\n  m2 alpha: report-T5.md: the push is blocked by the gate");
        expect(output).toContain("m3: unreachable: ssh host3 exited 255");
    });
});

describe("fleet questions", () => {
    test("one numbered list of every machine's holds with options, recommendation and what waits", () => {
        const box = fleet(remoteSnapshot("m2"));
        stubFleetScripts(box);
        const output = box.ok(["fleet", "questions"], { env: ENV, now: AT });
        expect(output).toStartWith("Open questions (1):\n");
        expect(output).toContain(
            [
                " 1. [m2 T7 beta] Ship the beta now?",
                "     1) yes => it ships tonight  (recommended)",
                "     2) no => it waits a week",
                "     blocks: the beta release",
                '     held 2 d; answer: bin/toli task answer m2/T7 "<answer>"',
            ].join("\n"),
        );
        expect(output).toContain("not read: m3: ssh host3 exited 255");
    });

    test("an inbox item asks something when a line after its title ends in a question mark", () => {
        expect(inboxQuestion("# talk from m2\nWe merged it.\nShould m2 cut v1.3 tonight?\n")).toBe(
            "Should m2 cut v1.3 tonight?",
        );
        expect(inboxQuestion("# Why?\nDone, nothing to decide.")).toBeNull();
    });
});

describe("fleet releases", () => {
    test("reads the release machine's clone: tag, commits since, unmerged nightlies, a cut in progress", () => {
        const box = fleet(remoteSnapshot("m2"));
        stubFleetScripts(box);
        const output = box.ok(["fleet", "releases", "alpha@m2"], { env: ENV, now: AT });
        expect(output).toBe(
            [
                "alpha (release machine m2)",
                "  latest tag: v1.2.0 (19 h ago); 5 commits on origin/main since",
                "  nightlies not merged into origin/main:",
                "    origin/m2/nightly +7 (tip 1 h ago)",
                "  cut in progress: release/v1.3.0 +2 (tip 0 min ago); release run j-9 (T44)",
                "  origin refs as of: 2 h ago (last fetch)",
            ].join("\n"),
        );
        expect(box.toli(["fleet", "releases", "alpha"], { env: ENV }).stderr).toContain(
            '"alpha" is not <project>@<machine>',
        );
    });

    test("the script reads origin's refs only and the deployed version is the first version field", () => {
        expect(releaseScript(["alpha"], "main")).not.toMatch(/git (-C "\$d" )?fetch/);
        expect(parseRelease("alpha", "m2", "error\tno origin/main in the clone", []).error).toBe(
            "no origin/main in the clone",
        );
        expect(findVersion({ data: { status: "ok", version: "v0.2.123" } })).toBe("v0.2.123");
        expect(findVersion({ data: [{ nested: { version: "1.0" } }] })).toBe("1.0");
        expect(findVersion({ ok: true })).toBeNull();
    });
});

describe("fleet say and start", () => {
    test("say types into every other machine's lead and prints ok or fail per machine", () => {
        const box = fleet(remoteSnapshot("m2"));
        stubFleetScripts(box);
        const result = box.toli(["fleet", "say", "hello leads", "--wait", "5"], { env: ENV });
        expect(result.code).toBe(1);
        expect(result.stdout.split("\n").sort()).toEqual(
            [
                "",
                "m2: ok received (lead:toli: pane shows the text; last line: the typed text)",
                "m3: fail unreachable (ssh host3 exited 255: ssh: connect to host host3 port 22: Connection refused)",
            ].sort(),
        );
        expect(result.stdout).not.toContain("m1");
        const unconfirmed = sayResult({
            machine: "x",
            local: false,
            ok: true,
            sections: parseSections("@@sent s:w\n@@screen\nsame"),
        });
        expect(unconfirmed.outcome).toBe("typed, not confirmed");
        expect(unconfirmed.status).toBe("fail");
        expect(sayResult({ machine: "x", local: false, ok: true, sections: [] }).outcome).toBe("no lead in tmux");
        const noInbound = { name: "x", ssh: "hx", root: "/srv/toli", inbound: false };
        expect(
            sayResult({ machine: "x", local: false, ok: false, reason: "takes no inbound ssh", fleet: noInbound })
                .status,
        ).toBe("skip");
    });

    // m2 answers `fleet say` after `m2Delay` seconds; m3 hangs (`exec sleep 30`) or refuses at once.
    function slowSayFleet(m2Delay: number, m3: "hang" | "refuse"): Sandbox {
        const box = fleet(remoteSnapshot("m2"));
        box.stub(
            "ssh",
            [
                SSH_STUB_ARGS,
                'case "$host" in',
                `  host2) cat >/dev/null; sleep ${m2Delay}; printf '%s\\n' '@@sent lead:toli' '@@seen' '@@screen' 'typed' ;;`,
                m3 === "hang"
                    ? "  host3) exec sleep 30 ;;"
                    : "  host3) cat >/dev/null; echo 'ssh: connect to host host3 port 22: Connection refused' >&2; exit 255 ;;",
                "  *) exit 255 ;;",
                "esac",
            ].join("\n"),
        );
        return box;
    }

    test("say bounds every machine by --wait: a hung ssh is a fail line, never a hang (T2086)", async () => {
        const box = slowSayFleet(0, "hang");
        const started = Date.now();
        const result = await box.toliAsync(["fleet", "say", "hello leads", "--wait", "2"], { env: ENV });
        expect(Date.now() - started).toBeLessThan(10_000);
        expect(result.code).toBe(1);
        expect(result.stdout).toContain("m2: ok received (lead:toli: pane shows the text; last line: typed)\n");
        expect(result.stdout).toContain("m3: fail unreachable (no answer from host3 within 2s)\n");
    }, 20_000);

    test("say prints each machine's line as soon as that machine answers (T2086)", () => {
        const box = slowSayFleet(2, "refuse");
        const result = box.toli(["fleet", "say", "hello leads", "--wait", "10"], { env: ENV });
        expect(result.stdout.split("\n").map((line) => line.split(":")[0])).toEqual(["m3", "m2", ""]);
    }, 20_000);

    test("say has no --steer: omp's one submit key already steers into a running turn (T2086)", () => {
        const box = fleet(remoteSnapshot("m2"));
        stubFleetScripts(box);
        const result = box.toli(["fleet", "say", "hi", "--steer", "--to", "m2"], { env: ENV });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("unknown option --steer");
    });

    test("start never touches a machine whose lead runs", () => {
        const box = fleet(remoteSnapshot("m2"));
        stubFleetScripts(box);
        const output = box.ok(["fleet", "start", "--message", "hi"], { env: ENV });
        expect(output).toContain("m2: lead already running: lead:toli omp\n");
        expect(
            startResult({ machine: "x", local: false, ok: true, sections: parseSections("@@started s:w") }).lead,
        ).toBe("started: s:w");
        expect(box.toli(["fleet", "start", "--session", "a b"], { env: ENV }).stderr).toContain(
            "--session and --window",
        );
    });

    test("start leaves the peer listener to the lead service: no second supervisor looping on its lock (T1946)", () => {
        const box = fleet(remoteSnapshot("m2"));
        stubFleetScripts(box);
        const result = box.toli(["fleet", "start", "--listener", "--message", "hi"], { env: ENV });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("unknown option --listener");
        const script = startScript({
            session: "toli",
            window: "lead",
            harness: "omp",
            key: null,
            message: null,
            attach: null,
            os: null,
        });
        expect(script).not.toContain("peer serve");
        expect(script).not.toContain("systemd-run");
    });

    test("a jawan is refused say and start before any machine is reached; it still reads the fleet (T1005)", () => {
        const box = fleet(remoteSnapshot("m2"));
        const route = "report to your lead; the lead uses bin/toli talk";
        for (const [jawan, who] of [
            [{ TOLI_TASK: "T5" }, "this jawan runs for T5"],
            [{ TOLI_ROLE: "jawan" }, "this is a jawan"],
        ] as const) {
            const reached = sshLog(box);
            for (const args of [
                ["fleet", "say", "verdict: PASS", "--to", "m2"],
                ["fleet", "start", "--message", "hi"],
            ]) {
                const refused = box.toli(args, { env: { ...ENV, ...jawan } });
                expect(refused.code).toBe(1);
                expect(refused.stdout).toBe("");
                expect(refused.stderr.trim()).toBe(
                    `toli: ${who}: fleet ${args[1]} types into other machines' lead panes; ${route}`,
                );
            }
            expect(sshLog(box)).toBe(reached);
            const env = { ...ENV, ...jawan };
            expect(box.ok(["fleet", "status"], { env })).toContain("m2: available");
            expect(box.ok(["fleet", "queues"], { env })).toContain("m2: queue");
        }
        // The lead (and a native subagent, which has the lead's environment) still types into m2's pane.
        const beforeLead = sshLog(box);
        const lead = box.toli(["fleet", "say", "hello leads", "--to", "m2", "--wait", "5"], { env: ENV });
        expect(lead.stderr).not.toContain(route);
        expect(sshLog(box).slice(beforeLead.length)).toContain("host2");
    });
});
