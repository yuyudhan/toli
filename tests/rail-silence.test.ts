// T4662: a project's release rail went dark and its stand-in was named by hand 1 h 25 m later, its held tasks still
// waiting on it. A rail (`project set --rail <machine>`, or a machine's own `lead rail` mark in its last snapshot) this
// coordinator has not heard from for 30 minutes now raises one inbox item per silence: the tasks it holds from here
// and a stand-in that has the rail's projects and was heard from lately.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RAIL_SILENT_MS, silentRails } from "../src/fleet/rail-silence.ts";
import type { Resources } from "../src/fleet/resources.ts";
import type { Task } from "../src/records/backlog.ts";
import { delegated, inbox } from "./delegate-fixture.ts";

const T0 = Date.parse("2026-03-04T08:00:00.000Z");
const minutes = (n: number): string => new Date(T0 + n * 60_000).toISOString();

/** A snapshot of `machine` taken at `at`, with its `projects`, load and own rail mark. */
function snapshot(machine: string, at: string, projects: string[], extra: Partial<Resources> = {}): Resources {
    return {
        machine,
        platform: "linux",
        cpus: 8,
        load1: 1,
        load5: 1,
        memTotalMB: 16000,
        memAvailableMB: 8000,
        diskFreeGB: 100,
        activeRuns: 0,
        maxRuns: 4,
        maxLoadPerCpu: 2,
        projects,
        available: true,
        reasons: [],
        at,
        queue: null,
        ...extra,
    };
}

describe("silentRails", () => {
    const task = { id: "T7", project: "app", title: "ship v2", status: "active", delegatedTo: ["r1/T3"] } as Task;

    test("names a rail silent 30 minutes, the tasks it holds, and the best stand-in", () => {
        const seen = {
            r1: snapshot("r1", minutes(0), ["app"]),
            busy: snapshot("busy", minutes(40), ["app"], { load1: 12 }),
            idle: snapshot("idle", minutes(40), ["app"], { load1: 2 }),
            other: snapshot("other", minutes(40), ["web"], { load1: 0 }),
            stale: snapshot("stale", minutes(1), ["app"], { load1: 0 }),
        };
        const heard = new Map(Object.entries(seen).map(([name, entry]) => [name, Date.parse(entry.at)]));
        const rails = new Map([["r1", ["app"]]]);
        const at = new Date(T0 + 29 * 60_000);
        expect(silentRails({ rails, seen, heard, tasks: [task], at })).toEqual([]);
        const later = new Date(T0 + RAIL_SILENT_MS + 60_000);
        expect(silentRails({ rails, seen, heard, tasks: [task], at: later })).toEqual([
            {
                machine: "r1",
                projects: ["app"],
                heardAt: T0,
                held: [{ id: "T7", project: "app", title: "ship v2", fid: "r1/T3" }],
                standIn: "idle",
            },
        ]);
    });

    test("prefers another rail of the project, and names none when no heard machine has the projects", () => {
        const seen = {
            r1: snapshot("r1", minutes(0), ["app"]),
            idle: snapshot("idle", minutes(40), ["app"], { load1: 0 }),
            r2: snapshot("r2", minutes(40), ["app"], { load1: 6, queue: { rail: ["app"] } as Resources["queue"] }),
        };
        const heard = new Map(Object.entries(seen).map(([name, entry]) => [name, Date.parse(entry.at)]));
        const at = new Date(T0 + 45 * 60_000);
        const [rail] = silentRails({ rails: new Map([["r1", ["app"]]]), seen, heard, tasks: [], at });
        expect(rail?.standIn).toBe("r2");
        const none = silentRails({ rails: new Map([["r1", ["web"]]]), seen, heard, tasks: [], at });
        expect(none.map((entry) => [entry.machine, entry.standIn])).toEqual([["r1", null]]);
        // A rail never heard from: nothing says it went dark.
        expect(silentRails({ rails: new Map([["r9", ["app"]]]), seen, heard, tasks: [], at })).toEqual([]);
    });
});

describe("the coordinator's tick", () => {
    test("posts one inbox item per silence of a project's rail, naming its held task and the stand-in", () => {
        const { m1, down } = delegated();
        down("m2");
        down("m3");
        m1.ok(["project", "set", "app", "--integration-branch", "main", "--rail", "m2"]);
        const seen = (m3At: string) =>
            writeFileSync(
                join(m1.root, "state", "fleet-seen.json"),
                JSON.stringify({ m2: snapshot("m2", minutes(0), ["app"]), m3: snapshot("m3", m3At, ["app"]) }),
            );
        const railItems = () => inbox(m1).filter((item) => item.title.startsWith("release rail m2"));
        seen(minutes(20));
        m1.ok(["job", "tick"], { now: minutes(20) });
        expect(railItems()).toEqual([]);

        seen(minutes(40));
        m1.ok(["job", "tick"], { now: minutes(40) });
        const [item, ...more] = railItems();
        expect(more).toEqual([]);
        expect(item?.title).toBe("release rail m2 silent 40m (app): 1 held task, stand-in m3");
        const body = readFileSync(item?.path ?? "", "utf8");
        expect(body).toContain("- T1 (app) parent work, delegated as m2/T1");
        expect(body).toContain("bin/toli task rehome m2/T1");
        expect(body).toContain("Stand-in: m3");

        seen(minutes(50));
        m1.ok(["job", "tick"], { now: minutes(50) });
        expect(railItems().length).toBe(1);
    });
});
