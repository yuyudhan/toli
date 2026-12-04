// A release rail (`bin/toli lead rail on [--project <p>]...`, docs/fleet.md "Release rails") cuts and ships releases and
// takes no builds or verifies: `pick`, `fleet queues`' suggestion and every other lead's balancing offer pass it over
// for ship work, and `bin/toli delegate` to it warns unless `--rail-ok`. Scout work and talk still reach it.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { brief, pair, tasks } from "./delegate-fixture.ts";
import { ENV, editBacklog, fleet, m3Answers, resourcesQueue, sshLog } from "./fleet-fixture.ts";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";
import { pass, queued, queuedOn, queueItems, T0, withTasks } from "./queues-fixture.ts";

type Pick = { machine: string | null; rejected: { machine: string; reasons: string[] }[] };

const EMPTY = { queued: 0, active: 0, held: 0, jawansRunning: 0, jawansQueued: 0, depth: 0 };

/** m2's snapshot: a clone of x, an empty queue, and a release rail for every project. */
const M2_RAIL = queued(0, { queue: { ...EMPTY, rail: true } });

/** m2's snapshot: a clone of x and y, an empty queue, and a release rail for x only. */
const M2_RAIL_X = queued(0, { projects: ["x", "y"], queue: { ...EMPTY, rail: ["x"] } });

function pickJson(box: Sandbox, argv: string[]): Pick {
    return JSON.parse(box.ok(["pick", ...argv, "--json"], { env: ENV })) as Pick;
}

describe("lead rail", () => {
    test("marks this machine a rail for every project or some, in config/machine.json and resources", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        expect(box.ok(["lead", "rail"])).toBe("not a release rail: this machine takes builds and verifies");
        expect(box.ok(["lead", "rail", "on", "--project", "app", "--project", "web"])).toBe(
            "release rail for app, web; pick, fleet queues and the other leads' offers give this machine no builds or verifies of app, web",
        );
        const machine = (): { lead?: { rail?: unknown } } =>
            JSON.parse(readFileSync(join(box.root, "config", "machine.json"), "utf8")) as { lead?: { rail?: unknown } };
        expect(machine().lead?.rail).toEqual(["app", "web"]);
        expect(resourcesQueue(box).rail).toEqual(["app", "web"]);
        expect(box.ok(["resources"], { env: ENV })).toContain("release rail for app, web; queue 0");
        expect(box.ok(["lead", "rail", "off", "--project", "app"])).toBe("release rail for web");
        expect(JSON.parse(box.ok(["lead", "rail", "--json"]))).toEqual(["web"]);

        expect(box.ok(["lead", "rail", "on"])).toBe(
            "release rail; pick, fleet queues and the other leads' offers give this machine no builds or verifies",
        );
        expect(machine().lead?.rail).toBe(true);
        expect(resourcesQueue(box).rail).toBe(true);
        expect(box.toli(["lead", "rail", "off", "--project", "web"]).stderr).toContain(
            "this machine is a release rail for every project: bin/toli lead rail off ends it",
        );
        box.ok(["peer", "init"]);
        expect(box.ok(["peer", "status"])).toContain("release rail: yes, for every project");
        expect(box.ok(["lead", "rail", "off"])).toBe("not a release rail: this machine takes builds and verifies");
        expect(machine().lead?.rail).toBeUndefined();
        expect(resourcesQueue(box).rail).toBeUndefined();
        expect(box.ok(["peer", "status"])).toContain("release rail: no");
        expect(box.toli(["lead", "rail", "maybe"]).stderr).toContain("usage: toli lead rail [on|off]");
    });

    test("the landing rail of a project is a release rail for it, alongside the lead rail mark", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        withProject(box, "app");
        withProject(box, "web");
        box.ok(["project", "set", "web", "--integration-branch", "main", "--rail", "m2"]);
        expect(resourcesQueue(box).rail).toBeUndefined();
        box.ok(["project", "set", "app", "--integration-branch", "main", "--rail", "m1"]);
        expect(resourcesQueue(box).rail).toEqual(["app"]);
        box.ok(["lead", "rail", "on", "--project", "web"]);
        expect(resourcesQueue(box).rail).toEqual(["app", "web"]);
    });
});

describe("pick and fleet queues pass a rail over for builds and verifies", () => {
    test("pick skips a rail for ship work, with or without a project, and still picks it for scout work", () => {
        const box = withTasks(M2_RAIL, 4);
        const reason = { machine: "m2", reasons: ["release rail: it takes no builds or verifies"] };
        expect(pickJson(box, []).rejected).toContainEqual(reason);
        const ship = pickJson(box, ["--project", "x"]);
        expect(ship.machine).toBe("m1");
        expect(ship.rejected).toContainEqual(reason);
        expect(pickJson(box, ["--project", "x", "--shape", "scout"]).machine).toBe("m2");
    });

    test("a rail for project x is skipped for ship work of x only", () => {
        const box = withTasks(M2_RAIL_X, 4);
        m3Answers(box, queuedOn("m3", 1, { projects: ["x", "y"] }));
        expect(pickJson(box, ["--project", "x"]).rejected).toContainEqual({
            machine: "m2",
            reasons: ["release rail for x: it takes no builds or verifies of x"],
        });
        expect(pickJson(box, ["--project", "y"]).machine).toBe("m2");
        expect(box.ok(["pick"], { env: ENV })).toBe("m2");
    });

    test("fleet queues shows a rail and suggests no delegation to it", () => {
        const box = withTasks(M2_RAIL, 4);
        const output = box.ok(["fleet", "queues"], { env: ENV });
        expect(output).toContain("m2: release rail; queue 0");
        expect(output).not.toContain("suggestion");
    });
});

describe("the balancer passes a rail over", () => {
    test("no offer goes to a rail, even with the shortest queue", async () => {
        const box = withTasks(M2_RAIL, 4);
        expect(await pass(box, T0)).toBeNull();
        expect(queueItems(box)).toEqual([]);
    });

    test("an offer to a rail for project x carries scout work of x and work of other projects, never builds of x", async () => {
        const box = withTasks(M2_RAIL_X, 3);
        withProject(box, "y");
        box.ok(["task", "add", "y", "other work"]);
        editBacklog(box, (all) => {
            const t3 = all.find((task) => task.id === "T3");
            if (t3 === undefined) throw new Error("no T3");
            t3.shape = "scout";
        });
        expect(await pass(box, T0)).toBe("queue: offered work to m2 (m1 4, m2 0)");
        const [offer] = queueItems(box);
        expect(offer).not.toContain("T1:");
        expect(offer).not.toContain("T2:");
        expect(offer).toContain("T3: bin/toli delegate m2 'task 3' --brief <file> --project x --shape scout");
        expect(offer).toContain("T4: bin/toli delegate m2 'other work' --brief <file> --project y");
    });

    test("a rail with an empty queue asks no one for work", async () => {
        const box = fleet(queued(5));
        box.ok(["lead", "rail", "on"]);
        expect(await pass(box, T0)).toBeNull();
        expect(sshLog(box)).not.toContain("inbox add");
    });
});

describe("delegate to a rail", () => {
    test("ship work goes with a warning naming the next machine; --rail-ok and scout work go without", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        withProject(m2, "app");
        m2.ok(["lead", "rail", "on", "--project", "app"]);
        const warned = m1.toli(["delegate", "m2", "build it", "--brief", brief(m1), "--project", "app"]);
        expect(warned.code).toBe(0);
        expect(warned.stdout).toContain("delegated to m2/T1");
        expect(warned.stderr.trim()).toBe(
            "m2 is a release rail for app: it takes no builds or verifies of app; " +
                "next by queue: m1, this machine (bin/toli pick --project app); --rail-ok sends it without this warning",
        );
        const verify = m1.toli(["delegate", "m2", "verify it", "--brief", brief(m1), "--project", "app", "--verify"]);
        expect(verify.stderr).toContain("m2 is a release rail for app");
        const ok = m1.toli(["delegate", "m2", "release it", "--brief", brief(m1), "--project", "app", "--rail-ok"]);
        expect(ok.stdout).toContain("delegated to m2/T3");
        expect(ok.stderr).toBe("");
        const scout = m1.toli([
            "delegate",
            "m2",
            "look at it",
            "--brief",
            brief(m1),
            "--project",
            "app",
            "--shape",
            "scout",
        ]);
        expect(scout.stderr).toBe("");
        const other = m1.toli(["delegate", "m2", "toli work", "--brief", brief(m1)]);
        expect(other.stderr).toBe("");
        expect(tasks(m2).map((task) => task.id)).toEqual(["T1", "T2", "T3", "T4", "T5"]);
    });

    test("--force skips the refusals, not the rail warning; --rail-ok with it sends silently", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        withProject(m2, "app");
        m2.ok(["lead", "rail", "on", "--project", "app"]);
        const forced = m1.toli(["delegate", "m2", "build it", "--brief", brief(m1), "--project", "app", "--force"]);
        expect(forced.code).toBe(0);
        expect(forced.stdout).toContain("delegated to m2/T1");
        expect(forced.stderr).toContain("m2 is a release rail for app");
        const both = m1.toli([
            "delegate",
            "m2",
            "build it too",
            "--brief",
            brief(m1),
            "--project",
            "app",
            "--force",
            "--rail-ok",
        ]);
        expect(both.stderr).toBe("");
    });
});
