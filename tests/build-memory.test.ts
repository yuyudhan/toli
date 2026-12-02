// A project's build memory need (`bin/toli project set <p> --build-memory <MB>`, docs/projects.md "Build memory"):
// a heavy-build slot of that project gets the larger of its need and the machine's build cap, when the machine can
// afford it (its RAM less its memory floor); otherwise the build is refused before it starts, never OOM-killed later.
import { describe, expect, test } from "bun:test";
import { totalmem } from "node:os";
import { slotMemoryMB } from "../src/fleet/build-memory.ts";
import { runs, scopeBox, scopeLines, start, TERMINAL_CGROUP, toliArgs } from "./build-slot-fixture.ts";
import { withProject } from "./helpers.ts";

describe("a heavy-build slot's memory cap with a project's build memory need", () => {
    test("no need, or no project: the machine's cap, unchanged", () => {
        expect(slotMemoryMB({ capMB: 6000, totalMB: 32_000, floorMB: 2048 }, null)).toBe(6000);
        expect(slotMemoryMB({ capMB: 6000, totalMB: 32_000, floorMB: 2048 }, { project: "app" })).toBe(6000);
        expect(slotMemoryMB({ capMB: 0, totalMB: 32_000, floorMB: 2048 }, { project: "app" })).toBe(0);
    });

    test("a need above the cap that the machine affords raises the cap to it; one below leaves the cap", () => {
        const box = { capMB: 6000, totalMB: 32_000, floorMB: 2048 };
        expect(slotMemoryMB(box, { project: "app", needMB: 12_000 })).toBe(12_000);
        expect(slotMemoryMB(box, { project: "app", needMB: 29_952 })).toBe(29_952);
        expect(slotMemoryMB(box, { project: "app", needMB: 4000 })).toBe(6000);
        // No cap stays no cap: the need still has to fit the machine.
        expect(slotMemoryMB({ ...box, capMB: 0 }, { project: "app", needMB: 12_000 })).toBe(0);
    });

    test("a need the machine cannot afford is refused, naming the need, the machine's RAM, floor and cap", () => {
        const box = { capMB: 6000, totalMB: 16_000, floorMB: 2048 };
        expect(() => slotMemoryMB(box, { project: "app", needMB: 13_953 })).toThrow(
            "app needs 13953 MB for one build (bin/toli project set app --build-memory 13953), more than this " +
                "machine can give one: 16000 MB of RAM less its 2048 MB floor (capacity.minMemAvailableMB) leaves " +
                "13952 MB, and its build cap (capacity.buildMemoryMax) is 6000 MB; build it on a machine with more " +
                "memory (bin/toli pick --project app)",
        );
        expect(() => slotMemoryMB({ ...box, capMB: 0 }, { project: "app", needMB: 20_000 })).toThrow(
            "its build cap (capacity.buildMemoryMax) is 0 (none)",
        );
    });
});

describe("bin/toli build-slot with a project's build memory need", () => {
    test("project set records it, list shows it, and the slot's scope gets max(need, cap)", async () => {
        const { box, scopeLog, env } = scopeBox(TERMINAL_CGROUP);
        const checkout = withProject(box, "app");
        expect(box.ok(["project", "set", "app", "--build-memory", "1024"])).toContain("build-memory=1024MB");
        expect(box.ok(["project", "list"])).toContain("build-memory=1024MB");
        const listed = JSON.parse(box.ok(["project", "list", "--json"])) as { buildMemoryMB: unknown }[];
        expect(listed[0]?.buildMemoryMB).toBe(1024);
        const raised = await start(box, toliArgs("build-slot", "--", "sh", "-c", "exit 0"), env, checkout).done;
        expect(raised.code).toBe(0);
        // Below the machine's cap (512 MB in scopeBox), the cap stands.
        box.ok(["project", "set", "app", "--build-memory", "100"]);
        expect((await start(box, toliArgs("build-slot", "--", "sh", "-c", "exit 0"), env, checkout).done).code).toBe(0);
        // Outside the project, the machine's cap.
        expect((await start(box, toliArgs("build-slot", "--", "sh", "-c", "exit 0"), env).done).code).toBe(0);
        const caps = scopeLines(scopeLog).map((line) => /MemoryMax=(\d+)M/.exec(line)?.[1]);
        expect(caps).toEqual(["1024", "512", "512"]);
        expect(box.ok(["project", "set", "app", "--build-memory", "none"])).not.toContain("build-memory=");
        const cleared = JSON.parse(box.ok(["project", "list", "--json"])) as { buildMemoryMB: unknown }[];
        expect(cleared[0]?.buildMemoryMB).toBeNull();
        for (const bad of ["0", "-5", "1.5", "12G"])
            expect(box.toli(["project", "set", "app", "--build-memory", bad]).stderr).toContain(
                "--build-memory must be a positive whole number of MB or none",
            );
    }, 60_000);

    test("a need beyond what the machine can give refuses the build before it starts", async () => {
        const { box, log, scopeLog, env } = scopeBox(TERMINAL_CGROUP);
        const checkout = withProject(box, "app");
        const need = Math.floor(totalmem() / (1024 * 1024)) * 2;
        box.ok(["project", "set", "app", "--build-memory", String(need)]);
        const refused = await start(box, toliArgs("build-slot", "--", "cargo", "build"), env, checkout).done;
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(`toli: app needs ${need} MB for one build`);
        expect(refused.stderr).toContain("its build cap (capacity.buildMemoryMax) is 512 MB");
        expect(runs(log)).toEqual([]);
        expect(scopeLines(scopeLog)).toEqual([]);
    }, 60_000);
});
