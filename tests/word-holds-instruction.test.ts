// T16: a coordinator's fleet check ("re-dispatch it now ... Reply 1 line") was held as "<peer> asks for the user's
// word" (src/records/word-holds.ts): `Reply 1 line` read as a pick of option 1. An instruction or status question from
// a peer Sardar is for the receiving lead to act on or answer by talk; only a message asking for the user's word is
// held.
import { describe, expect, test } from "bun:test";
import { pair } from "./delegate-fixture.ts";
import { withProject } from "./helpers.ts";
import { held, olderTalk, talkItem, ticking } from "./word-holds-fixture.ts";

describe("a peer Sardar's instruction or status question", () => {
    const CHECK =
        "hub fleet check 15:31Z: your T243/hub/T809 is active with no live run. If it is really running elsewhere or waiting on a verifier, mark it so; otherwise re-dispatch it now. Reply 1 line.";
    const SHORT = [
        "Status of app T12? Reply 2 lines.",
        "Is the app gate green again? Reply in 1 line.",
        "Reply 1-line status.",
    ];

    test("is not held, by the tick or on arrival; a push that needs the user's word still is", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        ticking(m1, 120);
        talkItem(m1, "m3", CHECK, 10);
        m1.ok(["job", "tick"]);
        expect(held(m1)).toEqual([]);
        m2.ok(["talk", "m1", CHECK]);
        for (const words of SHORT) m2.ok(["talk", "m1", words]);
        expect(held(m1)).toEqual([]);

        const push = "Push the app branch to main now? Asha's word needed. Reply 1 line: yes or no.";
        const pick = "The app release is ready. Release it today? Reply 1 to release, 2 to wait.";
        olderTalk(m1, "m2", push);
        olderTalk(m1, "m2", pick);
        expect(held(m1).map((task) => task.question)).toEqual([push, pick]);
    });
});
