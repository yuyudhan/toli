import { describe, expect, test } from "bun:test";
import { sandbox } from "./helpers.ts";

type Listed = { name: string; cron: string; state: object };

describe("job remove then add", () => {
    test("a job removed and re-added with a new cron is due at its next slot", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["job", "add", "release", "--cron", "0 * * * *", "--prompt", "check things"], {
            now: "2026-03-04T10:00:30",
        });
        const begun = JSON.parse(
            box.ok(["job", "begin", "release", "--via", "headless", "--json"], { now: "2026-03-04T11:00:05" }),
        ) as { runId: string };
        box.ok(["job", "finish", "release", begun.runId], { stdin: "done", now: "2026-03-04T11:20:00" });
        box.ok(["job", "remove", "release"], { now: "2026-03-04T12:20:00" });
        box.ok(["job", "add", "release", "--cron", "0 */2 * * *", "--prompt", "check again"], {
            now: "2026-03-04T12:37:35",
        });

        const listed = JSON.parse(box.ok(["job", "list", "--json"], { now: "2026-03-04T12:38:00" })) as Listed[];
        expect(listed.map(({ name, cron, state }) => ({ name, cron, state }))).toEqual([
            { name: "release", cron: "0 */2 * * *", state: { cron: "0 */2 * * *" } },
        ]);
        const due = (now: string): string[] =>
            (JSON.parse(box.ok(["job", "due", "--json"], { now })) as Listed[]).map((job) => job.name);
        expect(due("2026-03-04T13:59:00")).toEqual([]);
        expect(due("2026-03-04T14:00:30")).toEqual(["release"]);
        expect(due("2026-03-04T16:10:00")).toEqual(["release"]);
    });
});
