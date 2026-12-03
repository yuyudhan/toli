// A scheduled job's headless run is refused what its prompt forbids (src/jobs/run-guard.ts, T4735): it records no
// answer, files, starts or dispatches no work naming a held task, and starts no jawan but a scout. The rest of a job's
// work (holds, findings filed as tasks, scout jawans) stays open to it.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, withProject } from "./helpers.ts";
import { brief, coordinator, runs, spawnJson, waitFor } from "./jawan-fixture.ts";

// Several bin/toli processes and a detached run per test; on a loaded machine that passes Bun's 5 s default.
setDefaultTimeout(30_000);

const JOB = { TOLI_JOB_RUN: "progress 2026-12-03T01-53-00-000Z" };

/** T1 held on a merge question with a recommended option, T2 a scout task, T3 work whose note acts on T1's pick. */
function heldBox(): Sandbox {
    const box = coordinator();
    withProject(box, "alpha");
    box.ok(["task", "add", "alpha", "rail blocked"]);
    box.ok([
        "task",
        "hold",
        "T1",
        "--question",
        "Merge the 8 PRs without PR checks?",
        "--option",
        "merge => staging gets them",
        "--option",
        "wait => CI fix first",
        "--recommend",
        "merge",
    ]);
    box.ok(["task", "add", "alpha", "look around", "--shape", "scout"]);
    box.ok(["task", "add", "alpha", "merge the PRs", "--note", "T1 recommended pick: merge"]);
    box.stub("omp", `printf '%s' "$TOLI_JOB_RUN" > "${join(box.root, "jawan-job-env")}"`);
    return box;
}

describe("a scheduled job's headless run", () => {
    test("records no answer and starts, files or dispatches nothing that acts on a held task", () => {
        const box = heldBox();
        const answered = box.toli(["task", "answer", "T1", "merge"], { env: JOB });
        expect(answered.code).toBe(1);
        expect(answered.stderr).toContain("refusing to record an answer from scheduled job run progress");
        expect(answered.stderr).toContain("A recommended option is not an answer");

        const added = box.toli(["task", "add", "alpha", "merge now", "--note", "on T1's recommended option"], {
            env: JOB,
        });
        expect(added.code).toBe(1);
        expect(added.stderr).toContain("refusing to add a task from scheduled job run");
        expect(added.stderr).toContain("it names held T1");

        for (const id of ["T1", "T3"]) {
            const started = box.toli(["task", "start", id], { env: JOB });
            expect(started.code).toBe(1);
            expect(started.stderr).toContain(`refusing to start ${id} from scheduled job run`);
        }

        const scout = box.toli(["spawn", "--harness", "omp", "--task", "T2", "--brief", brief(box, "Act on T1")], {
            env: JOB,
        });
        expect(scout.code).toBe(1);
        expect(scout.stderr).toContain("refusing to spawn from scheduled job run");
        expect(scout.stderr).toContain("it names held T1");

        const ship = box.toli(
            ["spawn", "--harness", "omp", "--cwd", box.root, "--brief", brief(box, "Work: ship\nmerge 8 PRs")],
            { env: JOB },
        );
        expect(ship.code).toBe(1);
        expect(ship.stderr).toContain("it starts only scout jawans (Work: scout), not ship");

        expect(runs(box)).toEqual([]);
        const listed = box.ok(["task", "list"]).split("\n");
        expect(listed.map((line) => line.split("\t").slice(0, 2).join(" "))).toEqual([
            "T1 held",
            "T2 queued",
            "T3 queued",
        ]);
    });

    test("still raises holds, files findings and starts scout jawans, which run free of its refusals", async () => {
        const box = heldBox();
        expect(box.ok(["task", "add", "alpha", "CI dead on the rail", "--note", "seen 01:50Z"], { env: JOB })).toBe(
            "T4",
        );
        box.ok(
            ["task", "hold", "T4", "--question", "Chase CI?", "--option", "yes => chase", "--option", "no => wait"],
            {
                env: JOB,
            },
        );
        const run = JSON.parse(
            box.ok(["spawn", "--harness", "omp", "--task", "T2", "--brief", brief(box, "look"), "--json"], {
                env: JOB,
            }),
        ) as { id: string };
        await waitFor(box, run.id, (entry) => entry.inbox !== null);
        expect(readFileSync(join(box.root, "jawan-job-env"), "utf8")).toBe("");
    });

    test("leaves the user's own lead free to answer, start and dispatch ship work", async () => {
        const box = heldBox();
        box.ok(["task", "answer", "T1", "wait"]);
        box.ok(["task", "start", "T3"]);
        const ship = spawnJson(box, ["--harness", "omp", "--cwd", box.root, "--brief", brief(box, "Work: ship\nfix")]);
        await waitFor(box, ship.id, (entry) => entry.inbox !== null);
    });

    test("is marked for toli, and its prompt says a recommended option is not an answer", () => {
        const box = coordinator();
        box.ok(["job", "add", "every", "--cron", "* * * * *", "--prompt", "ping"]);
        box.stub("omp", `printf '%s' "$TOLI_JOB_RUN" > "${join(box.root, "job-env")}"`);
        box.ok(["job", "run", "every"]);
        expect(readFileSync(join(box.root, "job-env"), "utf8")).toMatch(/^every \S+$/);
        box.ok(["job", "add", "other", "--cron", "0 0 1 1 *", "--prompt", "pong"]);
        expect(box.ok(["job", "begin", "other", "--via", "session"])).toContain(
            "A recommended option is not an answer: a held task",
        );
    });
});
