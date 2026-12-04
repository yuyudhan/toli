// T5041 (Chirag's 26 Nov feedback, #6): peer questions became one hold each, so the same GOPRO-668 question from two
// peers held three tasks (T19, T20, T22); FYIs were held after the no-FYI rule; and answering a hold took a second,
// manual `talk` to each peer. A question on an open hold's subject (the same ticket key, or the same words from any
// machine) joins that hold; a message that asks nothing is never held; one `task answer` reaches every asker.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { inbox, tasks, trio } from "./delegate-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";
import { held } from "./word-holds-fixture.ts";

/** The GOPRO-668 triple as it reached Chirag's machine: m2 asks, m3 asks the same in its own words, m2 chases. */
const GOPRO_668 = [
    {
        from: "m2",
        words: "GOPRO-668: push the camera firmware fix to staging today? Chirag's word needed. Reply yes or no.",
    },
    { from: "m3", words: "Question for Chirag on GOPRO-668: may the firmware fix go to staging today, yes/no?" },
    { from: "m2", words: "Still waiting on GOPRO-668: can the firmware fix go to staging? Chirag's word needed." },
] as const;

/** The messages from `from` in `box`'s inbox, their bodies. */
function messagesFrom(box: Sandbox, from: string): string[] {
    return inbox(box)
        .filter((item) => item.title === `message from ${from}`)
        .map((item) => readFileSync(item.path, "utf8"));
}

describe("peer questions on one subject (the GOPRO-668 triple)", () => {
    test("hold once: the other peer's and the chaser's questions join that hold as notes", () => {
        const { m1, m2, m3 } = trio();
        withProject(m1, "gopro");
        const boxes = { m2, m3 };
        for (const { from, words } of GOPRO_668) boxes[from].ok(["talk", "m1", "--for-user", words]);
        const [hold, ...rest] = held(m1);
        expect(rest).toEqual([]);
        expect(hold?.question).toBe(GOPRO_668[0].words);
        expect(hold?.notes.filter((note) => note.includes("asks this too"))).toEqual([
            expect.stringContaining(`m3 asks this too`),
            expect.stringContaining(`m2 asks this too`),
        ]);
        expect(tasks(m1)).toHaveLength(1);
    }, 60_000);

    test("the same words from another peer join the hold too; another ticket is a hold of its own", () => {
        const { m1, m2, m3 } = trio();
        withProject(m1, "gopro");
        const same = "Which release day for the webshop: Monday or Tuesday?";
        m2.ok(["talk", "m1", "--for-user", same]);
        m3.ok(["talk", "m1", "--for-user", same]);
        expect(held(m1)).toHaveLength(1);
        m3.ok(["talk", "m1", "--for-user", "GOPRO-700: drop the old firmware branch? yes/no"]);
        m2.ok(["talk", "m1", "--for-user", "GOPRO-701: rename the camera bucket? yes/no"]);
        expect(held(m1).map((task) => task.question?.slice(0, 9))).toEqual(["Which rel", "GOPRO-700", "GOPRO-701"]);
    }, 60_000);

    test("one answer goes to every peer that asked it, and closes the hold: no second talk by hand", () => {
        const { m1, m2, m3 } = trio();
        withProject(m1, "gopro");
        const boxes = { m2, m3 };
        for (const { from, words } of GOPRO_668) boxes[from].ok(["talk", "m1", "--for-user", words]);
        const [hold] = held(m1);
        const answered = m1.ok(["task", "answer", hold?.id ?? "", "yes, push it to staging"]);
        expect(answered).toContain("answer sent to m2");
        expect(answered).toContain("answer sent to m3");
        expect(tasks(m1).find((task) => task.id === hold?.id)?.status).toBe("done");
        for (const box of [m2, m3]) {
            const replies = messagesFrom(box, "m1");
            expect(replies).toHaveLength(1);
            expect(replies[0]).toContain("yes, push it to staging");
            expect(replies[0]).toContain("GOPRO-668");
        }
        // The answered question asked again holds nothing new.
        m3.ok(["talk", "m1", "--for-user", GOPRO_668[1].words]);
        expect(held(m1)).toEqual([]);
    }, 60_000);
});

describe("a peer message that asks the user nothing", () => {
    test("an FYI or news is never held, even sent --for-user or from a toli before kinds", () => {
        const { m1, m2, m3 } = trio();
        withProject(m1, "gopro");
        m2.ok(["talk", "m1", "--for-user", "FYI: GOPRO-668 is on staging. Is anything else needed? No."]);
        m3.ok(["talk", "m1", "--for-user", "The GoPro nightly is green again; nothing needed from Chirag."]);
        const older = m1.ok(["inbox", "add", "--from", "m3", "--title", "message from m3"], {
            stdin: "FYI: Chirag's word needed? Not any more: GOPRO-668 shipped.",
        });
        expect(older).not.toContain("held");
        expect(held(m1)).toEqual([]);
        expect(
            m1.ok(["inbox", "add", "--from", "m2", "--title", "message from m2"], {
                stdin: "Nightly is green.\n\n- kind: user-question (asks for this machine's user's word)",
            }),
        ).toContain("asks no question (an FYI or news)");
        // A real question sent --for-user is still held.
        m2.ok(["talk", "m1", "--for-user", "GOPRO-669: ship the new mount to production? yes/no"]);
        expect(held(m1)).toHaveLength(1);
    }, 60_000);
});
