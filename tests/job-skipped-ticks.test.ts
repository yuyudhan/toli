import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "./helpers.ts";

type Begun = { runId: string };
type Listed = { stamp: string; status: string; file: string }[];

const due = (box: Sandbox, now: string): string[] =>
    (JSON.parse(box.ok(["job", "due", "--json"], { now })) as { name: string }[]).map((job) => job.name);

/** An every-five-minutes job whose run began at 10:00:30Z and is still in flight. */
function fiveMinuteRun(): { box: Sandbox; runId: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    box.ok(["job", "add", "often", "--cron", "*/5 * * * *", "--prompt", "x"], { now: "2026-03-04T09:58:00Z" });
    const begun = JSON.parse(
        box.ok(["job", "begin", "often", "--via", "session", "--json"], { now: "2026-03-04T10:00:30Z" }),
    ) as Begun;
    return { box, runId: begun.runId };
}

// T525: a */10 job's run took 69 minutes; its dropped ticks left no trace and its result sorted by finish time.
describe("ticks during a run in flight", () => {
    test("each slot due while a run is in flight gets exactly one skipped record and log line, never a wake", () => {
        const { box, runId } = fiveMinuteRun();
        const dir = join(box.root, "data", "jobs", "often");
        expect(due(box, "2026-03-04T10:04:50Z")).toEqual([]);
        expect(existsSync(dir)).toBe(false);
        for (const now of ["2026-03-04T10:05:10Z", "2026-03-04T10:06:00Z", "2026-03-04T10:09:59Z"])
            expect(due(box, now)).toEqual([]);
        box.ok(["job", "tick"], { now: "2026-03-04T10:12:00Z" });
        expect(due(box, "2026-03-04T10:12:30Z")).toEqual([]);
        expect(readdirSync(dir).sort()).toEqual([
            "2026-03-04T10-05-00-000Z-skipped.md",
            "2026-03-04T10-10-00-000Z-skipped.md",
        ]);
        expect(readFileSync(join(dir, "2026-03-04T10-05-00-000Z-skipped.md"), "utf8")).toContain(
            `tick 2026-03-04T10:05:00.000Z: skipped, run ${runId} in flight since 2026-03-04T10:00:30.000Z`,
        );
        const skippedLines = readFileSync(join(box.root, "logs", "tick.log"), "utf8")
            .split("\n")
            .filter((line) => line.includes(": skipped, run "));
        expect(skippedLines.map((line) => line.split(" ").slice(1, 5).join(" "))).toEqual([
            "job often: tick 2026-03-04T10:05:00.000Z:",
            "job often: tick 2026-03-04T10:10:00.000Z:",
        ]);
        const listed = JSON.parse(box.ok(["job", "results", "--json"])) as Listed;
        expect(listed.map((item) => item.status)).toEqual(["skipped", "skipped"]);
        expect(JSON.parse(box.ok(["job", "results", "--unseen", "--json"]))).toEqual([]);
        expect(JSON.parse(box.ok(["wake", "--json"]))).toEqual({ items: [], message: "" });
    });

    test("a result file is named by its run's start, so it sorts before the ticks skipped during the run", () => {
        const { box, runId } = fiveMinuteRun();
        due(box, "2026-03-04T10:11:00Z");
        const path = box.ok(["job", "finish", "often", runId], { stdin: "done", now: "2026-03-04T10:13:00Z" });
        expect(path.endsWith("/2026-03-04T10-00-30-000Z.md")).toBe(true);
        expect(readdirSync(join(box.root, "data", "jobs", "often")).sort()).toEqual([
            "2026-03-04T10-00-30-000Z.md",
            "2026-03-04T10-05-00-000Z-skipped.md",
            "2026-03-04T10-10-00-000Z-skipped.md",
        ]);
        const unseen = JSON.parse(box.ok(["job", "results", "--unseen", "--json"])) as Listed;
        expect(unseen.map((item) => [item.file, item.stamp])).toEqual([
            ["2026-03-04T10-00-30-000Z.md", "2026-03-04T10-13-00-000Z"],
        ]);
    });

    test("ack --through a shown result leaves a longer run that started earlier but finished later unread", () => {
        const { box, runId } = fiveMinuteRun();
        box.ok(["job", "add", "quick", "--cron", "0 0 1 1 *", "--prompt", "x"], { now: "2026-03-04T09:58:00Z" });
        const quick = JSON.parse(
            box.ok(["job", "begin", "quick", "--via", "session", "--json"], { now: "2026-03-04T10:01:00Z" }),
        ) as Begun;
        box.ok(["job", "finish", "quick", quick.runId], { stdin: "quick", now: "2026-03-04T10:02:00Z" });
        const shown = JSON.parse(box.ok(["job", "results", "--json"])) as Listed;
        expect(shown.map((item) => item.stamp)).toEqual(["2026-03-04T10-02-00-000Z"]);
        expect(box.ok(["job", "ack", "--through", "2026-03-04T10-02-00-000Z"])).toBe("acknowledged 1 job result");
        box.ok(["job", "finish", "often", runId], { stdin: "long run", now: "2026-03-04T11:09:00Z" });
        const unseen = JSON.parse(box.ok(["job", "results", "--unseen", "--json"])) as Listed;
        expect(unseen.map((item) => item.file)).toEqual(["2026-03-04T10-00-30-000Z.md"]);
        const woke = JSON.parse(box.ok(["wake", "--json"])) as { items: { title: string }[] };
        expect(woke.items.map((item) => item.title)).toEqual(["job often (ok)"]);
        expect(box.ok(["job", "ack"])).toBe("acknowledged 1 job result");
        expect(JSON.parse(box.ok(["job", "results", "--unseen", "--json"]))).toEqual([]);
    });
});
