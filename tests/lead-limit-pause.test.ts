// T5040: a headless lead turn that stops on a provider rate/usage limit naming a reset more than 2 minutes away pauses
// the lead until that reset (state/job-limits.json, shared with scheduled jobs): no omp starts in the window, waking
// items stay queued, one log line and one inbox item; after the reset one turn delivers the whole backlog. A shorter
// retry-after keeps the plain retry on the next pass.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inbox } from "./delegate-fixture.ts";
import type { Sandbox } from "./helpers.ts";
import { calls, type Lead, lead } from "./lead-stub.ts";

const T0 = "2026-11-26T09:00:00.000Z";
const at = (seconds: number): string => new Date(Date.parse(T0) + seconds * 1000).toISOString();
const DAY = 86_400;

function limited(retryAfter: number): Lead {
    const setup = lead();
    writeFileSync(
        join(setup.box.root, ".limit"),
        `Error: 429 rate_limit_error: This request would exceed your rate limit; retry-after: ${retryAfter}\n`,
    );
    setup.box.ok(["inbox", "add", "--from", "m2", "--title", "message from m2"], { stdin: "merge body", now: at(-60) });
    return setup;
}

function once(box: Sandbox, seconds: number): void {
    box.ok(["lead", "run", "--once"], { now: at(seconds) });
}

function pauseNotices(box: Sandbox): string[] {
    return inbox(box)
        .map((item) => item.title)
        .filter((title) => title.startsWith("lead paused until "));
}

function pauseLines(box: Sandbox): string[] {
    return readFileSync(join(box.root, "logs", "lead.log"), "utf8")
        .split("\n")
        .filter((line) => line.includes("lead turns paused until "));
}

describe("a headless lead turn that hits a rate limit", () => {
    test("with a 24 h retry-after makes one attempt and posts one inbox item in the window, then resumes with the backlog", () => {
        const setup = limited(DAY);
        const { box } = setup;
        const pending = join(box.root, "state", "lead", "pending.md");

        once(box, 0);
        expect(calls(setup)).toHaveLength(1);
        expect(readFileSync(pending, "utf8")).toContain("merge body");
        box.ok(["inbox", "add", "--from", "m2", "--title", "second from m2"], { stdin: "second body", now: at(60) });

        // Chirag's service passed every ~17 s for 14 minutes: none of those passes starts omp again.
        for (const seconds of [15, 30, 45, 120, 420, 14 * 60]) once(box, seconds);
        once(box, DAY - 30);
        expect(calls(setup)).toHaveLength(1);
        expect(pauseNotices(box)).toEqual([`lead paused until ${at(DAY)} (rate/usage limit)`]);
        expect(pauseLines(box)).toHaveLength(1);

        rmSync(join(box.root, ".limit"));
        once(box, DAY + 15);
        expect(calls(setup)).toHaveLength(2);
        const wake = calls(setup)[1] ?? "";
        expect(wake).toContain("merge body");
        expect(wake).toContain("second body");
        expect(existsSync(pending)).toBe(false);
        expect(pauseNotices(box)).toHaveLength(1);
    });

    test("with a short retry-after keeps retrying on the next pass, with no pause", () => {
        const setup = limited(60);
        const { box } = setup;
        once(box, 0);
        once(box, 15);
        once(box, 30);
        expect(calls(setup)).toHaveLength(3);
        expect(pauseNotices(box)).toEqual([]);
        expect(pauseLines(box)).toEqual([]);
    });
});
