// T4714: small models printed their verdict as the final message and exited 0 without `job finish`; the result led
// with toli's note, so the verdict was buried, and a negated `Needs` line still marked it [needs you].
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./helpers.ts";

const PROMPT =
    "Check the tags. Return at most 3 lines; the first line is 'TAGGED <tag> at <UTC>' when a tag appeared, else 'ON TRACK: newest <tag> at <UTC>'.";

type Recorded = { status: string; path: string };

/** One headless run of a job whose omp prints "Working..." on stderr and `finalMessage` on stdout, then exits 0. */
function runOnce(finalMessage: string): { result: Recorded; text: string; wake: string } {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    writeFileSync(join(box.root, "config", "persona.json"), JSON.stringify({ user: "Robin" }));
    box.ok(["job", "add", "tags", "--cron", "0 0 1 1 *", "--prompt", PROMPT]);
    const message = join(box.root, "final-message");
    writeFileSync(message, finalMessage);
    box.stub("omp", `echo "Working..." >&2\ncat "${message}"`);
    box.ok(["job", "run", "tags"]);
    const [result] = JSON.parse(box.ok(["job", "results", "--json"])) as Recorded[];
    if (result === undefined) throw new Error("no result recorded");
    // `wake --json` is toli's own output, its shape fixed by src/records/wake.ts.
    const woken: { message: string } = JSON.parse(box.ok(["wake", "--json"]));
    return { result, text: readFileSync(result.path, "utf8"), wake: woken.message };
}

describe("a headless run that exits 0 without `job finish`", () => {
    test("its final message stating the job's verdict line is the result, ok, and keeps the raw capture", () => {
        const { result, text, wake } = runOnce(
            "Ji Robin.\nON TRACK: newest v1.2 at 10:00Z.\n\n- Nothing needs your decision.\n- **Needs Robin:** nothing.\n",
        );
        expect(result.status).toBe("ok");
        expect(text).toMatch(/- status: ok\n\nJi Robin\.\nON TRACK: newest v1\.2 at 10:00Z\./);
        expect(text).toContain("omp exited 0 without calling `bin/toli job finish`");
        expect(text).toContain("```text\nWorking...\nJi Robin.");
        expect(wake).not.toContain("marked [needs you]");
        expect(wake).toContain("- job tags (ok): Ji Robin. ON TRACK: newest v1.2 at 10:00Z.");
    });

    test("a final message without the job's verdict line is recorded unfinished, not [needs you]", () => {
        const { result, text, wake } = runOnce("Tags look the same as before; nothing new to act on.\n");
        expect(result.status).toBe("unfinished");
        expect(text).toContain("- status: unfinished");
        expect(text).toContain("it states none of the job's verdict lines (TAGGED, ON TRACK)");
        expect(wake).not.toContain("marked [needs you]");
        expect(wake).toContain("- job tags (unfinished): Tags look the same as before; nothing new to act on.");
    });

    test("no final message at all is unfinished and says so", () => {
        const { result, wake } = runOnce("");
        expect(result.status).toBe("unfinished");
        expect(wake).not.toContain("marked [needs you]");
        expect(wake).toContain(
            "- job tags (unfinished): omp exited 0 without calling `bin/toli job finish` and printed no final message: result unfinished.",
        );
    });

    test("a real Needs line for the user in the final message is still marked [needs you]", () => {
        const { result, wake } = runOnce(
            "TAGGED v1.3 at 10:00Z\n- **Needs Robin:** a GitLab token for the release box.\n",
        );
        expect(result.status).toBe("ok");
        expect(wake).toContain("- [needs you] job tags (ok): TAGGED v1.3 at 10:00Z");
    });
});
