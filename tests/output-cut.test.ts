// A jawan's final output and a wake's item body are shortened when long: the cut falls on a line boundary, never
// inside a line, and the shortened text always names the file holding the whole of it, relative to toli's root.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { headLines, tailLines } from "../src/core/line-cut.ts";
import { brief, coordinator, spawnJson, waitFor } from "./jawan-fixture.ts";

// The spawn test waits on a detached run (up to 10 s per waitFor), past Bun's 5 s default on a loaded machine.
setDefaultTimeout(30_000);

/** `count` numbered lines, each long enough that a few thousand characters hold only a few dozen of them. */
function numbered(count: number): string[] {
    return Array.from({ length: count }, (_, index) => `line ${index + 1} ${"x".repeat(90)}`);
}

describe("a jawan's final output", () => {
    test("keeps whole lines from the end and names the full log, relative to the root", async () => {
        const box = coordinator();
        const lines = numbered(200);
        const script = join(box.root, "output.txt");
        writeFileSync(script, `${lines.join("\n")}\nfinal answer\n`);
        box.stub("omp", `cat >/dev/null; cat "${script}"`);
        const started = spawnJson(box, ["--harness", "omp", "--brief", brief(box), "--cwd", box.root]);
        const done = await waitFor(box, started.id, (run) => run.inbox !== null);
        const inbox = readFileSync(done.inbox ?? "", "utf8");
        const fence = inbox.split("```text\n")[1]?.split("\n```")[0] ?? "";
        const [marker = "", ...kept] = fence.split("\n");
        const log = done.logPath.slice(box.root.length + 1);
        expect(marker).toBe(`[... earlier output cut; the full output is in ${log}]`);
        expect(kept.at(-1)).toBe("final answer");
        const whole = [...lines, "final answer"];
        expect(whole.slice(whole.length - kept.length)).toEqual(kept);
        expect(kept.join("\n").length).toBeLessThanOrEqual(4000);
    });
});

describe("a wake's item body", () => {
    test("keeps whole lines from the start and names the item's file, relative to the root", () => {
        const box = coordinator();
        const path = join(box.root, "config", "machine.json");
        const machine = JSON.parse(readFileSync(path, "utf8")) as { lead?: Record<string, unknown> };
        writeFileSync(path, JSON.stringify({ ...machine, lead: { ...machine.lead, hideSardarChatter: false } }));
        const lines = numbered(200);
        box.ok(["inbox", "add", "--from", "m2", "--title", "long"], { stdin: lines.join("\n") });
        const wake = JSON.parse(box.ok(["wake", "--json"])) as { items: { body: string; path: string }[] };
        const [item] = wake.items;
        const body = (item?.body ?? "").split("\n");
        const marker = body.at(-1) ?? "";
        const kept = body.slice(0, -1);
        expect(marker).toMatch(/^\[\.\.\. truncated; the full text is in data\/inbox\/[^/\]]+\.md\]$/);
        expect(kept.length).toBeGreaterThan(0);
        // The item's header lines come first; every body line kept is whole, the last one included.
        const bodyKept = kept.filter((line) => line.startsWith("line "));
        expect(bodyKept.length).toBeGreaterThan(0);
        for (const line of bodyKept) expect(lines).toContain(line);
        expect(lines).toContain(kept.at(-1) ?? "");
        expect(kept.join("\n").length).toBeLessThanOrEqual(4000);
    });
});

describe("headLines and tailLines", () => {
    test("keep whole lines within the limit, null when the text fits, empty when one line alone is longer", () => {
        expect(headLines("ab\ncd", 5)).toBeNull();
        expect(tailLines("ab\ncd", 5)).toBeNull();
        expect(headLines("ab\ncd\nef", 5)).toBe("ab\ncd");
        expect(headLines("ab\ncd\nef", 4)).toBe("ab");
        expect(tailLines("ab\ncd\nef", 5)).toBe("cd\nef");
        expect(tailLines("ab\ncd\nef", 4)).toBe("ef");
        expect(headLines("abcdefgh\nij", 5)).toBe("");
        expect(tailLines("ab\nabcdefgh", 5)).toBe("");
    });
});
