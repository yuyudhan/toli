// The verdict lines a job's prompt asks for (src/jobs/verdict.ts), read when a headless run exits 0 without
// `bin/toli job finish` (T4714).
import { describe, expect, test } from "bun:test";
import { deriveResult, verdictWords } from "../src/jobs/verdict.ts";

describe("verdictWords", () => {
    test("reads every capitalised template after 'first line' to its sentence end, past apostrophes in words", () => {
        const prompt = [
            "Keep the state file (first line 'Last updated: <UTC>', list asks under 'Needs Robin').",
            "At the slot's last round the result's first line is either 'RELEASED <slot>: <tag>', 'NONE NEEDED <slot>' or 'RED: no release in <slot>'.",
            "Never quote 'SECRET' outside that sentence.",
        ].join(" ");
        expect(verdictWords(prompt)).toEqual(["RELEASED", "NONE NEEDED", "RED"]);
    });
});

describe("deriveResult", () => {
    const prompt = "The first line is 'TAGGED <tag>' or 'ON TRACK: <tag>'.";

    test("a verdict word must start a line and end at a word boundary, past list and bold marks", () => {
        expect(deriveResult(prompt, "Hi.\n- **ON TRACK:** v1").status).toBe("ok");
        expect(deriveResult(prompt, "TAGGEDS v1").status).toBe("unfinished");
        expect(deriveResult(prompt, "It was TAGGED v1").status).toBe("unfinished");
    });

    test("a job naming no verdict line takes any final message; an empty one is unfinished", () => {
        expect(deriveResult("check things", "all green").status).toBe("ok");
        expect(deriveResult("check things", " \n").status).toBe("unfinished");
    });
});
