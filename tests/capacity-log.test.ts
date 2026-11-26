import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./helpers.ts";

const machineFile = (root: string): string => join(root, "config", "machine.json");
const capacity = (root: string): unknown => JSON.parse(readFileSync(machineFile(root), "utf8")).capacity;
const logLines = (root: string): string[] => {
    const file = join(root, "logs", "capacity.log");
    return existsSync(file) ? readFileSync(file, "utf8").trimEnd().split("\n") : [];
};

describe("capacity log", () => {
    test("capacity set records who changed what and why; a refused value writes nothing", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const set = box.ok(["capacity", "set", "buildSlots=2", "maxRuns=7", "--reason", "heat at 100 C"], {
            env: { TOLI_TASK: "T9" },
        });
        expect(set).toBe(
            "capacity: buildSlots default -> 2, maxRuns default -> 7 (by jawan for T9: heat at 100 C; logs/capacity.log)",
        );
        expect(capacity(box.root)).toEqual({ buildSlots: 2, maxRuns: 7 });
        expect(logLines(box.root)).toHaveLength(1);
        expect(logLines(box.root)[0]).toMatch(
            /^\S+Z jawan for T9: buildSlots default -> 2, maxRuns default -> 7 \(heat at 100 C\)$/,
        );

        box.ok(["capacity", "set", "maxRuns=default", "--reason", "cooled down", "--by", "m2's lead"], {
            env: { TOLI_TASK: "" },
        });
        expect(capacity(box.root)).toEqual({ buildSlots: 2 });
        expect(logLines(box.root)[1]).toMatch(/ m2's lead: maxRuns 7 -> default \(cooled down\)$/);

        expect(box.toli(["capacity", "set", "maxRuns=5"]).stderr).toContain('needs --reason "<why>"');
        expect(box.toli(["capacity", "set", "speed=5", "--reason", "x"]).stderr).toContain("key one of maxRuns");
        expect(box.toli(["capacity", "set", "buildSlots=0", "--reason", "x"]).stderr).toContain("positive integer");
        expect(capacity(box.root)).toEqual({ buildSlots: 2 });
        expect(logLines(box.root)).toHaveLength(2);
        expect(box.ok(["capacity", "log", "--lines", "1"])).toContain("m2's lead: maxRuns 7 -> default");
    });

    test("the tick records an edit made outside toli, once, and a later set logs only its own change", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["capacity", "set", "maxRuns=7", "--reason", "heat"]);
        const machine = JSON.parse(readFileSync(machineFile(box.root), "utf8")) as Record<string, unknown>;
        writeFileSync(machineFile(box.root), JSON.stringify({ ...machine, capacity: { maxRuns: 8, cargoJobs: 6 } }));

        box.ok(["job", "tick"]);
        const outside = logLines(box.root)[1] ?? "";
        expect(outside).toMatch(
            / outside toli \(config\/machine\.json edited directly\): cargoJobs default -> 6, maxRuns 7 -> 8 \(no reason recorded\)$/,
        );
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).toContain(
            "capacity changed outside toli: cargoJobs default -> 6, maxRuns 7 -> 8",
        );
        box.ok(["job", "tick"]);
        expect(logLines(box.root)).toHaveLength(2);

        writeFileSync(machineFile(box.root), JSON.stringify({ ...machine, capacity: { maxRuns: 4, cargoJobs: 6 } }));
        box.ok(["capacity", "set", "buildSlots=1", "--reason", "one build at a time"]);
        expect(logLines(box.root).slice(2)).toEqual([
            expect.stringMatching(/ outside toli .*: maxRuns 8 -> 4 \(no reason recorded\)$/),
            expect.stringMatching(/: buildSlots default -> 1 \(one build at a time\)$/),
        ]);
    });
});
