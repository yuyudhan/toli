import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadMachine } from "../src/core/config.ts";
import { beginJob, dueJobs, finishJob, jobSubcommands } from "../src/jobs/jobs.ts";
import { commandIn, inProcess, type Sandbox, sandbox } from "./helpers.ts";

describe("a job whose cron changed (in process)", () => {
    const setup = (cron: string, createdAt: string): { box: Sandbox; dueAt: (at: string) => string[] } => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        commandIn(box.root, jobSubcommands.add, { TOLI_NOW: createdAt })(["daily", "--cron", cron, "--prompt", "x"]);
        const dueAt = (at: string): string[] => {
            let names: string[] = [];
            inProcess(box.root, () => {
                names = dueJobs(new Date(at), loadMachine()).map((job) => job.name);
            });
            return names;
        };
        return { box, dueAt };
    };
    const runAt = (box: Sandbox, at: string): void => {
        inProcess(
            box.root,
            () => {
                const begun = beginJob("daily", "headless");
                finishJob("daily", begun.runId, "done", "ok", true);
            },
            { TOLI_NOW: at },
        );
    };
    const setCron = (box: Sandbox, cron: string): void => {
        const file = join(box.root, "config", "jobs.json");
        const config = JSON.parse(readFileSync(file, "utf8")) as { jobs: { name: string; cron: string }[] };
        for (const job of config.jobs) if (job.name === "daily") job.cron = cron;
        writeFileSync(file, JSON.stringify(config));
    };

    test("a new slot between the last run and the edit does not fire; the next one does", () => {
        const { box, dueAt } = setup("3 9 * * *", "2026-11-20T08:00:00");
        expect(dueAt("2026-11-27T09:03:10")).toEqual(["daily"]);
        runAt(box, "2026-11-27T09:03:20");
        expect(dueAt("2026-11-27T09:04:00")).toEqual([]);
        setCron(box, "27 9 * * *");
        expect(dueAt("2026-11-27T14:39:00")).toEqual([]);
        expect(dueAt("2026-11-28T09:26:00")).toEqual([]);
        expect(dueAt("2026-11-28T09:27:10")).toEqual(["daily"]);
    });

    test("an unchanged cron still catches up a missed slot once", () => {
        const { box, dueAt } = setup("0 * * * *", "2026-03-04T10:00:30");
        expect(dueAt("2026-03-04T10:30:00")).toEqual([]);
        runAt(box, "2026-03-04T11:00:10");
        expect(dueAt("2026-03-04T11:30:00")).toEqual([]);
        expect(dueAt("2026-03-04T15:10:00")).toEqual(["daily"]);
    });

    test("a dated job edited to a date already passed this year does not fire on the edit", () => {
        const { box, dueAt } = setup("0 5 1 12 *", "2026-11-01T10:00:00");
        expect(dueAt("2026-11-27T10:00:00")).toEqual([]);
        setCron(box, "0 5 20 11 *");
        expect(dueAt("2026-11-27T10:01:00")).toEqual([]);
        expect(dueAt("2026-12-01T05:00:10")).toEqual([]);
        expect(dueAt("2027-11-20T05:00:10")).toEqual(["daily"]);
    });

    test("existing state without a stored cron adopts the current cron at first sight without firing", () => {
        const { box, dueAt } = setup("0 * * * *", "2026-03-04T10:00:30");
        runAt(box, "2026-03-04T11:00:10");
        const file = join(box.root, "state", "jobs.json");
        const state = JSON.parse(readFileSync(file, "utf8")) as { jobs: Record<string, { cron?: string }> };
        const daily = state.jobs.daily;
        if (daily === undefined) throw new Error("no state for daily");
        delete daily.cron;
        writeFileSync(file, JSON.stringify(state));
        expect(dueAt("2026-03-04T15:10:00")).toEqual([]);
        expect(dueAt("2026-03-04T16:00:10")).toEqual(["daily"]);
    });
});
