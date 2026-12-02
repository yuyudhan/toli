// T3603: a worker on a toli without talk kinds held a coordinator's own `talk` order ("... Reply 1 line. Decided by
// <machine> Sardar.") as "<coordinator> asks for the user's word", with talk's `- kind: sardar` footer run on, and
// raised that hold back to the coordinator, where it landed in the user's Needs-you queue and as a `[needs you]` wake
// line though it only restated the coordinator's order. A raised or reported hold that only restates a Sardar message
// this machine sent is its lead's to answer (src/records/delegated-word.ts); a real question still reaches the user.
// T3748: the worker's task then sat held for nobody, so the coordinator answers it for the worker's lead on arrival.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { inbox, type Task, type Trio, tasks, trio } from "./delegate-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

const ORDER =
    "m1 re T3587: the ingestion gate line in your notes may still pass --build-arg TOKEN. Remove that --build-arg from your copy; the gate now passes it as a BuildKit secret. Reply 1 line. Decided by m1 Sardar.";
const FOOTER =
    "- kind: sardar (for this machine's lead: answer it with `bin/toli talk m1` or do it; never a hold for the user)";
const SHIP = "How should the release ship: tag or branch?";
const ASK = "Push the app release to main today? Asha's word needed.";
const CHASE =
    "m1 rail chase 09:55Z: v0.1.59 received. Please send retest-v0.1.59.md to m1. Next: v0.1.60 keys + ETA, blockers? Reply 1 line.";

/** m1 is the coordinator; m2 is its worker, with project app. */
function fleet(): Trio {
    const machines = trio();
    machines.m2.ok([
        "init",
        "--name",
        "m2",
        "--role",
        "worker",
        "--coordinator-ssh",
        "host1",
        "--coordinator-root",
        machines.m1.root,
    ]);
    withProject(machines.m2, "app");
    return machines;
}

function held(box: Sandbox): Task[] {
    return tasks(box).filter((task) => task.status === "held");
}

function needsTotal(box: Sandbox): number {
    return (JSON.parse(box.ok(["needs", "--json"])) as { total: number }).total;
}

/** m2 holds a new task in app with `question`, as a toli without talk kinds held a peer's message on arrival. */
function holdOnWorker(box: Sandbox, title: string, question: string): void {
    box.ok(["task", "add", "app", title]);
    const id = tasks(box).at(-1)?.id ?? "";
    box.ok(["task", "hold", id, "--question", question, "--option", "yes => go on", "--option", "no => wait"]);
}

function needsYouLines(box: Sandbox): string[] {
    return box
        .ok(["wake"])
        .split("\n")
        .filter((line) => line.startsWith("- [needs you]"));
}

describe("a peer Sardar's talk order held for the user on the receiving machine (T3603)", () => {
    test("raised back to the sender, it is never held for the user there nor marked [needs you]", () => {
        const { m1, m2 } = fleet();
        m1.ok(["talk", "m2", ORDER]);
        expect(held(m2)).toEqual([]);
        // What a toli before talk kinds did with that message: its words and the run-on kind footer as the question.
        holdOnWorker(m2, `m1 asks for the user's word: ${ORDER.slice(0, 80)}`, `${ORDER} ${FOOTER}`);
        m2.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);
        expect(needsTotal(m1)).toBe(0);
        const item = inbox(m1).at(-1);
        expect(item?.title).toContain("m2/T1 held");
        expect(
            readFileSync(item?.path ?? "", "utf8")
                .trimEnd()
                .split("\n")
                .at(-1),
        ).toStartWith("- kind: sardar (m2/T1 only restates this machine's own Sardar message to m2");
        expect(needsYouLines(m1)).toEqual([]);
    }, 30_000);

    test("a real question raised beside it, and a --for-user talk held there, still reach the user", () => {
        const { m1, m2 } = fleet();
        m1.ok(["talk", "m2", ORDER]);
        holdOnWorker(m2, `m1 asks for the user's word: ${ORDER.slice(0, 80)}`, `${ORDER} ${FOOTER}`);
        holdOnWorker(m2, "cut the release", SHIP);
        // A question for m2's user, held there on arrival and raised to the coordinator, where the user is.
        m1.ok(["talk", "m2", "--for-user", ASK]);
        expect(held(m2).map((task) => task.question)).toEqual([`${ORDER} ${FOOTER}`, SHIP, ASK]);
        // A worker question that quotes the order inside its own words asks something of its own.
        holdOnWorker(m2, "gate change", `Before I do it: "${ORDER}" also drops the cache step; keep it?`);
        m2.ok(["job", "tick"]);
        expect(held(m1).map((task) => task.question)).toEqual([
            `m2/T2 asks: ${SHIP}`,
            `m2/T3 asks: ${ASK}`,
            `m2/T4 asks: Before I do it: "${ORDER}" also drops the cache step; keep it?`,
        ]);
        expect(needsTotal(m1)).toBe(3);
        expect(needsYouLines(m1)).toHaveLength(3);
    }, 30_000);

    test("a Sardar order and chase never hold on the receiver; one an older toli held is answered back as work (T3748)", () => {
        const { m1, m2 } = fleet();
        m1.ok(["talk", "m2", ORDER]);
        m1.ok(["talk", "m2", CHASE]);
        m2.ok(["job", "tick"]);
        expect(held(m2)).toEqual([]);
        expect(needsTotal(m2)).toBe(0);
        expect(needsTotal(m1)).toBe(0);
        // What a toli before talk kinds held for its user on arrival, raised back to m1 by the tick.
        holdOnWorker(m2, `m1 asks for the user's word: ${CHASE.slice(0, 80)}`, `${CHASE} ${FOOTER}`);
        m2.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);
        expect(needsTotal(m1)).toBe(0);
        expect(needsYouLines(m1)).toEqual([]);
        // m1's tick delivers the answer: m2's task is released as its lead's work, not the user's question.
        m1.ok(["job", "tick"]);
        const task = tasks(m2).find((entry) => entry.question === `${CHASE} ${FOOTER}`);
        expect(task?.status).toBe("queued");
        expect(task?.notes.at(-1)).toContain("A: Not a question for the user: it restates m1's Sardar message");
        expect(held(m2)).toEqual([]);
        expect(needsTotal(m2)).toBe(0);
        // m1's own record of that update says it answered for m2's lead instead of holding. It is found by its title,
        // not as the newest item: m1's tick also starts the coordinator's fleet check, which posts to m1's inbox.
        const record = inbox(m1).find((item) => item.title.includes(`m2/${task?.id} held`));
        expect(readFileSync(record?.path ?? "", "utf8")).toContain("answered for m2's lead");
        // A --for-user talk is the user's question and still holds on the receiver.
        m1.ok(["talk", "m2", "--for-user", ASK]);
        expect(held(m2).map((entry) => entry.question)).toEqual([ASK]);
    }, 60_000);
});
