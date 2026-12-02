// Buried work (data/reports/T3104-buried-work.md "The 5 causes"; src/records/buried.ts): answered holds resume, dead
// owners are re-homed, orphans are counted, deferred tasks come back on their date, and a parent whose delegations all
// closed says so.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brief, delegated, pair, parent, tasks } from "./delegate-fixture.ts";
import { editBacklog } from "./fleet-fixture.ts";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

const START = "2026-03-04T08:00:00.000Z";

function coordinator(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    withProject(box, "alpha");
    return box;
}

/** The Next block's lines after its `Next (n):` header. */
function next(text: string): string[] {
    const lines = text.split("\n");
    return lines.slice(lines.findIndex((line) => line.startsWith("Next (")) + 1);
}

/** A finished `bin/toli remote` run of `task` on m2, as its record names it. */
function remoteRun(box: Sandbox, task: string, finished: string, lastLine: string): void {
    const dir = join(box.root, "data", "projects", "alpha", "runs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, `${task}-${finished.replace(/[:.]/g, "-")}-m2.md`),
        [
            "# remote m2",
            "",
            "- from: m1",
            "- project: alpha",
            `- task: ${task}`,
            `- started: ${START}`,
            `- finished: ${finished}`,
            "",
            "## Output",
            "",
            lastLine,
            "",
        ].join("\n"),
    );
}

type Buried = { line: string; command: string };

function localBuried(box: Sandbox, now: string): Buried[] {
    return (JSON.parse(box.ok(["fleet", "check", "--local", "--json"], { now })) as { buried: Buried[] }).buried;
}

describe("answered work resumes (cause 1)", () => {
    test("an answered task no run took up since, and a hold whose answer is recorded, each get one resume-now line", () => {
        const box = coordinator();
        box.ok(["task", "add", "alpha", "ship it"]);
        box.ok(["task", "add", "alpha", "asked long ago"]);
        box.ok(["task", "start", "T1", "--agent", "remote:m2:bg_7"], { now: START });
        const hold = ["--question", "ok to push?", "--option", "yes => push", "--option", "no => stop"];
        box.ok(["task", "hold", "T1", ...hold], { now: "2026-03-04T08:05:00.000Z" });
        remoteRun(box, "T1", "2026-03-04T08:06:00.000Z", "held: waiting on the push question");
        const answered = box.ok(["task", "answer", "T1", "yes"], { now: "2026-03-04T08:10:00.000Z" });
        expect(answered).toContain("unblocked: dispatch T1 now");
        expect(tasks(box).find((task) => task.id === "T1")?.status).toBe("active");

        // T2's answer landed but it is still held (recorded outside `task answer`, or by an older toli).
        box.ok(["task", "hold", "T2", ...hold], { now: START });
        editBacklog(box, (all) => {
            const task = all.find((entry) => entry.id === "T2");
            if (task !== undefined) Object.assign(task, { answer: "no", answeredAt: "2026-03-04T08:01:00.000Z" });
        });

        const lines = next(box.ok(["digest"], { now: "2026-03-04T09:00:00.000Z" }));
        expect(lines).toContain(
            '  - resume now: T2 (alpha) is still held, but its answer "no" was recorded 59m ago: bin/toli task answer T2 "no" releases it; then dispatch it with the answer in its brief (toli-dispatch skill)',
        );
        expect(lines).toContain(
            '  - resume now: T1 (alpha) was answered 50m ago ("yes") and no run took it up since: re-dispatch it now (bin/toli spawn --task T1 --brief <file>, or bin/toli task start T1 --agent <id>), or hold/drop/done it',
        );
        // One line each: the generic stale line for T1 is left out.
        expect(lines.some((line) => line.includes("T1 (alpha) is active but"))).toBe(false);
        expect(localBuried(box, "2026-03-04T09:00:00.000Z").map((entry) => entry.line)).toEqual([
            'resume now: T2 (alpha) is still held, but its answer "no" was recorded 59m ago',
            'resume now: T1 (alpha) was answered 50m ago ("yes") and no run took it up since',
        ]);

        // A new run recorded after the answer takes it up: no resume line.
        box.ok(["task", "start", "T1", "--agent", "remote:m2:bg_8"], { now: "2026-03-04T09:01:00.000Z" });
        expect(box.ok(["digest"], { now: "2026-03-04T09:05:00.000Z" })).not.toContain("resume now: T1");
    });
});

describe("delegations on a dead owner are re-homed (cause 2)", () => {
    test("an owner unheard for 2 h, or removed as a peer, puts a re-home line up; rehome queues the task again", () => {
        const { m1, m2 } = delegated();
        const later = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
        writeFileSync(
            join(m1.root, "state", "fleet-seen.json"),
            JSON.stringify({ m2: { at: new Date().toISOString() } }),
        );
        expect(m1.ok(["digest"], { now: later(1) })).not.toContain("re-home");
        const silent = next(m1.ok(["digest"], { now: later(3) })).find((line) => line.includes("re-home"));
        expect(silent).toStartWith("  - re-home: T1 (app) is delegated to m2/T1, but m2 not heard from for 3h: ");
        expect(silent).toContain("bin/toli task rehome m2/T1");

        writeFileSync(
            join(m1.root, "config", "peers.json"),
            JSON.stringify({
                peers: [
                    {
                        name: "m2",
                        key: "",
                        fingerprint: "fp-m2",
                        cert: "",
                        certSig: "",
                        addrs: [],
                        allow: ["talk"],
                        pairedAt: START,
                        pairedBy: "owner",
                        status: "active",
                    },
                ],
            }),
        );
        const removed = m1.ok(["peer", "remove", "m2"]).split("\n");
        expect(removed).toContain("1 open delegation on m2, which no longer reports here:");
        expect(removed.find((line) => line.startsWith("- T1 (app) via m2/T1: "))).toContain(
            "bin/toli task rehome m2/T1",
        );
        expect(m1.ok(["digest"])).toContain("re-home: T1 (app) is delegated to m2/T1, but m2 was removed as a peer");

        expect(m1.ok(["task", "rehome", "m2/T1", "--reason", "m2 removed"])).toContain("T1\tqueued\tm2/T1 re-homed");
        expect(parent(m1)).toMatchObject({ status: "queued" });
        expect(m1.ok(["digest"])).not.toContain("re-home:");
        // A late report from the old owner never puts the work back there.
        m2.ok(["task", "done", "T1", "--commit", "late"]);
        expect(parent(m1).status).toBe("queued");
        expect(m1.toli(["task", "rehome", "m2/T1"]).stderr).toContain("m2/T1 is already handed back");
    });
});

describe("orphans (cause 3)", () => {
    test("orphans past the Next block's five stale lines are counted with their ids", () => {
        const box = coordinator();
        const ids = ["T1", "T2", "T3", "T4", "T5", "T6", "T7"];
        for (const id of ids) box.ok(["task", "add", "alpha", `slice ${id}`]);
        for (const [index, id] of ids.entries()) {
            box.ok(["task", "start", id, "--agent", `remote:m2:bg_${index + 1}`], { now: START });
            // Ends 08:11 to 08:17: the oldest five (T1-T5) get the Next block's stale lines, T6 and T7 do not.
            remoteRun(box, id, `2026-03-04T08:1${index + 1}:00.000Z`, "context full");
        }
        // T7 changed after its run ended: stale, but not an orphan.
        box.ok(["task", "pin", "T7"], { now: "2026-03-04T08:30:00.000Z" });

        const lines = next(box.ok(["digest"], { now: "2026-03-04T09:00:00.000Z" }));
        expect(lines.slice(0, 5).map((line) => /^ {2}- (T\d+) \(alpha\) is active/.exec(line)?.[1])).toEqual([
            "T1",
            "T2",
            "T3",
            "T4",
            "T5",
        ]);
        expect(lines.filter((line) => line.includes("orphan"))).toEqual([
            "  - 1 more orphan (T6): active, the last run ended and nothing updated the task since: bin/toli fleet check lists each one's stale line and how to re-dispatch it; or close it with proof (bin/toli task done --report/--commit) or drop it",
        ]);
        // Fleet check lists every stale task with its own line, so it adds no orphans line.
        expect(localBuried(box, "2026-03-04T09:00:00.000Z")).toEqual([]);
    });

    test("an orphan whose stale line is shown is not listed again, and its stale line stays at the top of Next", () => {
        const box = coordinator();
        box.ok(["task", "add", "alpha", "first"]);
        box.ok(["task", "start", "T1", "--agent", "remote:m2:bg_1"], { now: START });
        remoteRun(box, "T1", "2026-03-04T08:20:00.000Z", "context full");

        const lines = next(box.ok(["digest"], { now: "2026-03-04T09:00:00.000Z" }));
        expect(lines[0]).toStartWith("  - T1 (alpha) is active but its run remote:m2:bg_1 ended 40m ago");
        expect(lines.filter((line) => line.includes("orphan"))).toEqual([]);
    });
});

describe("task defer (cause 4)", () => {
    test("the task leaves active and comes back to Needs-you on its date", () => {
        const box = coordinator();
        box.ok(["task", "add", "alpha", "remind the user about repos"]);
        box.ok(["task", "start", "T1"], { now: START });
        expect(box.toli(["task", "defer", "T1"]).stderr).toContain("task defer needs --until");
        const out = box.ok(["task", "defer", "T1", "--until", "2026-03-10", "--reason", "next week"], { now: START });
        expect(out).toContain("T1 deferred: off the active list, back in Needs-you on 2026-03-10T00:00:00.000Z");
        expect(tasks(box).find((task) => task.id === "T1")?.status).toBe("held");

        const needs = (now: string) => (JSON.parse(box.ok(["needs", "--json"], { now })) as { total: number }).total;
        expect(needs("2026-03-09T23:00:00.000Z")).toBe(0);
        expect(box.ok(["digest"], { now: "2026-03-09T23:00:00.000Z" })).not.toContain("T1");
        expect(needs("2026-03-10T00:00:01.000Z")).toBe(1);
        expect(box.ok(["needs"], { now: "2026-03-10T00:00:01.000Z" })).toContain(
            "Deferred until 2026-03-10T00:00:00.000Z (next week): take it up now?",
        );

        // A new hold on a deferred task asks at once.
        box.ok(["task", "defer", "T1", "--until", "2026-03-20"], { now: "2026-03-10T01:00:00.000Z" });
        box.ok(["task", "hold", "T1", "--question", "which repo?", "--option", "a => A", "--option", "b => B"], {
            now: "2026-03-10T02:00:00.000Z",
        });
        expect(needs("2026-03-10T02:00:00.000Z")).toBe(1);
        box.ok(["task", "answer", "T1", "a"], { now: "2026-03-10T03:00:00.000Z" });
        box.ok(["task", "done", "T1", "--note", "reminded"]);
        const closed = box.toli(["task", "defer", "T1", "--until", "2026-03-30"], { now: "2026-03-10T04:00:00.000Z" });
        expect(closed.stderr).toContain("T1 is done: nothing to defer");
    });
});

describe("parent links (cause 5)", () => {
    test("a parent whose delegations all closed without closing it says child closed; handback re-queues it", () => {
        const { m1, m2 } = delegated();
        m1.ok(["delegate", "m2", "more work", "--brief", brief(m1), "--for", "T1"]);
        m2.ok(["task", "done", "T1", "--commit", "a1"]);
        // One delegation still open: the parent waits on it, nothing is buried.
        expect(m1.ok(["digest"])).not.toContain("child closed");
        m2.ok(["task", "drop", "T2"]);
        expect(parent(m1).status).toBe("active");
        expect(next(m1.ok(["digest"]))).toContain(
            "  - child closed: T1 (app) is active, but every delegation of it closed (m2/T1 done; m2/T2 dropped) and nothing else works on it: close or continue: bin/toli task done T1 --report <the child's report> when they did the work, bin/toli task drop T1, or dispatch the rest (toli-dispatch skill)",
        );
        m1.ok(["task", "done", "T1", "--commit", "a1"]);
        expect(m1.ok(["digest"])).not.toContain("child closed");

        // The only child done closes the parent; one handed back queues it again for the fleet.
        const other = delegated();
        other.m2.ok(["task", "handback", "T1", "--reason", "not cloned here"]);
        expect(parent(other.m1)).toMatchObject({ status: "queued" });
        expect(other.m1.ok(["digest"])).not.toContain("child closed");
    });
});

describe("stale waits on another machine (T578)", () => {
    const at = (hours: number) => new Date(Date.parse(START) + hours * 3_600_000).toISOString();

    test("a wait naming a machine whose delegations of the task all closed is shown at once", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "release"]);
        m1.ok(["task", "start", "T1", "--agent", "ReleaseSub"]);
        m1.ok(["delegate", "m2", "verify slice", "--brief", brief(m1), "--for", "T1"]);
        // The lead restates the wait in its own words: the slice's own wait marker is gone.
        m1.ok(["task", "wait", "T1", "--on", "m2: verify of abc1, then report upstream"]);
        expect(m1.ok(["digest"])).not.toContain("stale wait");
        m2.ok(["task", "done", "T1", "--commit", "abc1"]);
        expect(parent(m1)).toMatchObject({ status: "active", waitingOn: "m2: verify of abc1, then report upstream" });
        const line = next(m1.ok(["digest"])).find((entry) => entry.includes("stale wait"));
        expect(line).toStartWith(
            '  - stale wait: T1 (app) is active, waiting on "m2: verify of abc1, then report upstream", but every delegation of it to m2 closed (m2/T1 done): ',
        );
        expect(line).toContain("bin/toli task done T1 --report <the child's report>");
        // Its generic waiting line is left out: the stale-wait line names the task.
        expect(
            next(m1.ok(["digest"])).filter((entry) => entry.startsWith("  - T1 (app) is active, waiting on")),
        ).toEqual([]);
        expect(localBuried(m1, new Date().toISOString()).some((entry) => line?.includes(entry.line))).toBe(true);
        m1.ok(["task", "start", "T1", "--agent", "ReleaseSub2"]);
        expect(m1.ok(["digest"])).not.toContain("stale wait");
    });

    test("a wait naming a machine with no delegation there is shown once it sat untouched for 12 h", () => {
        const { m1 } = pair();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "verify"], { now: START });
        m1.ok(["task", "start", "T1", "--agent", "VerifySub"], { now: START });
        m1.ok(["task", "wait", "T1", "--on", "m2 (placed there by m3): verify of abc1"], { now: START });
        m1.ok(["task", "add", "app", "deploy"], { now: START });
        m1.ok(["task", "wait", "T2", "--on", "the Friday deploy window on m1"], { now: START });
        expect(m1.ok(["digest"], { now: at(11) })).not.toContain("stale wait");
        const lines = next(m1.ok(["digest"], { now: at(13) })).filter((entry) => entry.includes("stale wait"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toStartWith(
            '  - stale wait: T1 (app) is active, waiting on "m2 (placed there by m3): verify of abc1" for 13h, but no delegation of it to m2 or m3 is recorded here, so no result comes back by itself: ',
        );
        expect(lines[0]).toContain('bin/toli talk m2 "<is it done?>"');
    });
});
