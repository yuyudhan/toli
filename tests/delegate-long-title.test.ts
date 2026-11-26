// A delegation title over the receiver's limit (src/peer/envelope.ts TITLE_MAX less the "delegate " label) is never
// refused: it goes trimmed with an ellipsis, and the whole title travels as the first line of the task's note.
import { describe, expect, test } from "bun:test";
import { brief, pair, tasks } from "./delegate-fixture.ts";
import { withProject } from "./helpers.ts";

describe("delegate with a long title", () => {
    test("a title over the receiver's limit is trimmed with an ellipsis, never refused; the note keeps it whole", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        m1.ok(["task", "add", "app", "parent work"]);
        const long = `${"z".repeat(240)} end`;
        const run = m1.toli(["delegate", "m2", long, "--brief", brief(m1), "--note", "his words", "--for", "T1"]);
        expect(run.code).toBe(0);
        expect(run.stdout).toContain("delegated to m2/T1");
        expect(run.stderr).toContain(
            "the title is 244 characters; it goes trimmed to 191 (the receiver refuses longer)",
        );
        const [received] = tasks(m2);
        expect(received?.title).toBe(`${"z".repeat(190)}…`);
        expect(received?.notes).toEqual([`full title: ${long}\nhis words`, "delegated by m1/T1"]);
        expect(tasks(m1)[0]).toMatchObject({ status: "active", agent: "m2/T1" });
    });
});
