import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "./helpers.ts";

// A headless job run's omp thinking level (a job's `thinking`) and which runs keep their omp session (T5200).
describe("headless job runs", () => {
    function tickBox(): Sandbox {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["job", "add", "every", "--cron", "* * * * *", "--prompt", "ping"], { now: "2026-03-04T10:00:30" });
        box.stub("omp", `echo "$@" > "${join(box.root, "omp-args")}"\necho "stub omp output"`);
        return box;
    }

    test("job add takes --thinking <level>, which reaches omp as --thinking; a job without one passes none", () => {
        const box = tickBox();
        box.ok(["job", "add", "deep", "--cron", "0 0 * * *", "--prompt", "x", "--thinking", "high"]);
        const listed = box.ok(["job", "list"]).split("\n");
        expect(listed.find((line) => line.startsWith("deep\t"))).toContain("thinking=high");
        expect(listed.find((line) => line.startsWith("every\t"))).not.toContain("thinking");
        expect(box.ok(["job", "run", "deep"])).toContain("thinking high");
        expect(readFileSync(join(box.root, "omp-args"), "utf8")).toContain(
            "--model anthropic/claude-sonnet-5-5 --thinking high [toli job deep",
        );
        box.ok(["job", "run", "every"]);
        expect(readFileSync(join(box.root, "omp-args"), "utf8")).not.toContain("--thinking");
        expect(
            box.toli(["job", "add", "bad", "--cron", "0 0 * * *", "--prompt", "x", "--thinking", "hard"]).stderr,
        ).toContain("--thinking must be one of off, minimal, low, medium, high, xhigh, max, auto");
    });

    test("a hand-edited thinking level omp does not know is refused before the run starts", () => {
        const box = tickBox();
        const config = join(box.root, "config", "jobs.json");
        const file = JSON.parse(readFileSync(config, "utf8")) as { jobs: Record<string, unknown>[] };
        for (const job of file.jobs) job.thinking = "extreme";
        writeFileSync(config, JSON.stringify(file));
        const run = box.toli(["job", "run", "every"]);
        expect(run.code).not.toBe(0);
        expect(run.stderr).toContain(
            'job every: thinking in config/jobs.json must be one of off, minimal, low, medium, high, xhigh, max, auto, got "extreme"',
        );
        expect(existsSync(join(box.root, "omp-args"))).toBe(false);
    });

    test("keeps a failed run's omp session for its resume hint, an ok run's among the job's last 3, and prune removes old ones", () => {
        const box = tickBox();
        const exitFlag = join(box.root, "omp-exit");
        box.stub(
            "omp",
            [
                'while [ "$#" -gt 0 ]; do if [ "$1" = --session-dir ]; then dir="$2"; fi; shift; done',
                'mkdir -p "$dir" && echo "{}" > "$dir/s1.jsonl"',
                'echo "[Recovery] Main: omp --resume s1"',
                `exit "$(cat "${exitFlag}" 2>/dev/null || echo 0)"`,
            ].join("\n"),
        );
        const sessions = join(box.root, "state", "job-sessions");
        const resultText = (): string => {
            const dir = join(box.root, "data", "jobs", "every");
            const newest = readdirSync(dir).sort().at(-1) as string;
            return readFileSync(join(dir, newest), "utf8");
        };
        const kept = (): string[] => readdirSync(sessions).sort();
        for (const minute of ["05", "06", "07"]) box.ok(["job", "run", "every"], { now: `2026-03-04T10:${minute}:00` });
        const ok = kept();
        expect(ok.length).toBe(3);
        const okFile = join(sessions, ok[2] as string, "s1.jsonl");
        expect(resultText()).toContain(`--session-dir ${join(sessions, ok[2] as string)} --resume ${okFile}`);

        writeFileSync(exitFlag, "1");
        box.ok(["job", "run", "every"], { now: "2026-03-04T10:08:00" });
        const failed = kept().filter((runId) => !ok.includes(runId));
        expect(failed.length).toBe(1);
        const file = join(sessions, failed[0] as string, "s1.jsonl");
        expect(existsSync(file)).toBe(true);
        expect(resultText()).toContain(`--session-dir ${join(sessions, failed[0] as string)} --resume ${file}`);

        // A fourth ok run drops the oldest ok run's session; the failed run's stays, not counted among the 3.
        rmSync(exitFlag);
        box.ok(["job", "run", "every"], { now: "2026-03-04T10:09:00" });
        const after = kept();
        expect(after.length).toBe(4);
        expect(after).not.toContain(ok[0] as string);
        expect(after).toContain(failed[0] as string);

        type Pruned = { items: { kind: string; target: string }[] };
        const fresh = JSON.parse(box.ok(["prune", "--json"])) as Pruned;
        expect(fresh.items.filter((item) => item.kind === "job-session")).toEqual([]);
        const later = JSON.parse(box.ok(["prune", "--apply", "--json"], { now: "2099-01-01T00:00:00" })) as Pruned;
        expect(later.items.filter((item) => item.kind === "job-session").map((item) => item.target)).toEqual(
            after.map((runId) => join("state", "job-sessions", runId)),
        );
        expect(readdirSync(sessions)).toEqual([]);
    });
});
