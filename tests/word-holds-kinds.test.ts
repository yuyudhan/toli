// T3171: Sardars held a coordinator's own chases ("hub rail chase 08:15Z: ... status? ... Reply 1-3 lines.") and
// orders ("Re-dispatch it now ... Reply 1 line. Decided by hub Sardar.") as "hub asks for the user's word", so the
// user and the coordinator had to answer each one. A Sardar's talk (`- kind: sardar`) is the receiving lead's to
// answer or do; only `talk --for-user` (`- kind: user-question`) asks the user there (src/records/talk-kind.ts).
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pair } from "./delegate-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";
import { held, olderTalk, talkItem, ticking } from "./word-holds-fixture.ts";

const CHASE =
    "hub rail chase 08:15Z: staging still v0.1.52. Status of release/2026-11-26-1 (gate just verify result, second-machine verify, MR, tag, CI)? Slot 12-15 IST closes 09:30Z; send MT-RELEASE or RED with cause. Any blocker I can clear (build slot, verifier)? Reply 1-3 lines.";
const ORDER =
    "hub from the 06:45Z speed review: (1) move your GoPro rail cron onto the 3-h grid; (2) skip the duplicate MR pipeline when nightly is already green on the same sha; (3) land 77ed0d56 plus a retry on the new flaky test. Reply 1 line when done. Decided by hub Sardar.";

/** The newest inbox item's body on `box`. */
function newestInboxBody(box: Sandbox): string {
    const items = JSON.parse(box.ok(["inbox", "list", "--json"])) as { path: string }[];
    const newest = items.at(-1);
    if (newest === undefined) throw new Error("no inbox item");
    return readFileSync(newest.path, "utf8");
}

describe("a peer Sardar's status ask or order", () => {
    test("is refused as a user hold: never held on arrival or by the tick, from a toli with kinds or without", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        ticking(m1, 120);
        m2.ok(["talk", "m1", CHASE]);
        m2.ok(["talk", "m1", ORDER]);
        // From a toli before kinds: the same words with no `- kind:` line, on arrival and at the tick.
        olderTalk(m1, "m3", CHASE);
        talkItem(m1, "m3", ORDER, 5);
        m1.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);
        expect(m1.ok(["inbox", "list"])).toContain("message from m2");
    }, 30_000);

    test("one whose words ask for the user's word is refused with a hint unless sent with --for-user", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        const ask = "Push the app release to main? Asha's word needed.";
        const sent = m2.toli(["talk", "m1", ask]);
        expect(sent.code).toBe(0);
        expect(sent.stderr).toContain("bin/toli talk m1 --for-user");
        expect(held(m1)).toEqual([]);
        expect(newestInboxBody(m1)).toContain("- kind: sardar");
        expect(olderTalk(m1, "m3", `${ask}\n\n- kind: sardar (for this machine's lead)`)).toContain(
            "not held for the user's word: m3 sent it as a Sardar message",
        );
        expect(held(m1)).toEqual([]);

        expect(m2.toli(["talk", "m1", "--for-user", ask]).stderr).not.toContain("--for-user");
        expect(held(m1).map((task) => task.question)).toEqual([ask]);
        // A status ask the sender marks as a question for the user is held as it says.
        m2.ok(["talk", "m1", "--for-user", "Is the webshop slot still 12-15 IST today?"]);
        expect(held(m1)).toHaveLength(2);
    }, 30_000);

    test("the compact wake marks only a --for-user message [needs you]", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m2.ok(["talk", "m1", "Could you re-dispatch T957 now? Reply 1 line."]);
        m2.ok(["talk", "m1", "--for-user", "Could you pick the app release day: Monday or Tuesday?"]);
        const lines = m1.ok(["wake"]).split("\n");
        expect(lines.filter((line) => line.startsWith("- [needs you]"))).toEqual([
            expect.stringContaining("Could you pick the app release day"),
        ]);
        expect(lines.some((line) => line.includes("re-dispatch T957"))).toBe(true);
    }, 30_000);
});
