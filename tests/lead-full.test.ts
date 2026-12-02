import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { queued, T0, withTasks } from "./queues-fixture.ts";

describe("lead full", () => {
    test("a bare lead full prints the status and marks nothing; marking takes --reason", () => {
        const box = withTasks(queued(0), 0);
        const file = join(box.root, "state", "lead", "full.json");
        expect(box.ok(["lead", "full"])).toBe("not full: this machine takes work");
        expect(box.ok(["lead", "full", "--json"])).toBe("null");
        expect(existsSync(file)).toBe(false);
        for (const args of [
            ["--until", "2h"],
            ["--by", "the user"],
            ["--reason", " "],
        ]) {
            expect(box.toli(["lead", "full", ...args]).stderr).toContain('marking this machine full needs --reason "');
            expect(existsSync(file)).toBe(false);
        }

        box.ok(["lead", "full", "--reason", "earlyoom"]);
        const marked = readFileSync(file, "utf8");
        const status = box.ok(["lead", "full", "--status"]);
        expect(status).toBe("full: earlyoom (until lead full --clear), set by m1's lead");
        expect(box.ok(["lead", "full"])).toBe(status);
        expect(readFileSync(file, "utf8")).toBe(marked);

        box.ok(["lead", "full", "--stop", "--reason", "OS upgrade", "--by", "the coordinator"]);
        const stopped = readFileSync(file, "utf8");
        expect(box.ok(["lead", "full"])).toStartWith("full: maintenance STOP in force since ");
        expect(readFileSync(file, "utf8")).toBe(stopped);
        expect(box.ok(["lead", "full", "--clear"])).toStartWith("maintenance STOP cleared (set by the coordinator");
        expect(existsSync(file)).toBe(false);
        expect(box.ok(["lead", "full"])).toBe("not full: this machine takes work");
        expect(existsSync(file)).toBe(false);
    });

    test("lead full --reason records the reason, its end and who set it", () => {
        const box = withTasks(queued(0), 0);
        const env = { TOLI_NOW: T0 };
        box.ok(["lead", "full", "--reason", "earlyoom", "--until", "2h", "--by", "the user"], { env });
        expect(JSON.parse(box.ok(["lead", "full", "--status", "--json"], { env }))).toEqual({
            reason: "earlyoom",
            since: T0,
            until: "2026-11-10T11:00:00.000Z",
            by: "the user",
        });
        expect(box.ok(["lead", "full"], { env })).toBe(
            "full: earlyoom (until 2026-11-10T11:00:00.000Z), set by the user",
        );
        box.ok(["lead", "full", "--reason", "release work only"], { env });
        expect(JSON.parse(box.ok(["lead", "full", "--json"], { env }))).toEqual({
            reason: "release work only",
            since: T0,
            until: null,
            by: "m1's lead",
        });
    });
});
