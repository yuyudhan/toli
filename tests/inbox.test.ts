import { describe, expect, test } from "bun:test";
import { readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "./helpers.ts";

type Item = { from: string; title: string; unseen: boolean; path: string; stamp: string };

const items = (box: Sandbox, ...flags: string[]): Item[] =>
    JSON.parse(box.ok(["inbox", "list", "--json", ...flags])) as Item[];

function deliver(box: Sandbox, from: string, title: string, now: string, body = "details"): string {
    return box.ok(["inbox", "add", "--from", from, "--title", title], { stdin: body, now });
}

describe("inbox", () => {
    test("items list oldest first with title and sender, all unseen", () => {
        const box = sandbox();
        deliver(box, "m2", "second", "2026-03-04T10:00:02Z");
        deliver(box, "m3", "first", "2026-03-04T10:00:01Z");
        expect(items(box).map((item) => [item.from, item.title, item.unseen])).toEqual([
            ["m3", "first", true],
            ["m2", "second", true],
        ]);
    });

    test("ack marks everything listed seen; later deliveries are unseen again", () => {
        const box = sandbox();
        deliver(box, "m2", "one", "2026-03-04T10:00:00Z");
        deliver(box, "m2", "two", "2026-03-04T10:01:00Z");
        expect(items(box)).toHaveLength(2);
        expect(box.ok(["inbox", "ack"])).toBe("acknowledged 2 inbox items");
        expect(items(box, "--unseen")).toEqual([]);
        expect(items(box)).toHaveLength(2);
        expect(box.ok(["inbox", "list", "--unseen"])).toBe("inbox: nothing unseen");

        deliver(box, "m3", "three", "2026-03-04T10:02:00Z");
        expect(items(box, "--unseen").map((item) => item.title)).toEqual(["three"]);
        expect(box.ok(["inbox", "ack"])).toBe("acknowledged 1 inbox item");
        expect(box.ok(["inbox", "ack"])).toBe("acknowledged 0 inbox items");
    });

    test("ack covers only what a listing showed; a later arrival stays unread", () => {
        const box = sandbox();
        deliver(box, "m2", "shown", "2026-03-04T10:00:00Z");
        expect(box.ok(["inbox", "list", "--unseen"])).toContain("shown");
        deliver(box, "m2", "arrived after", "2026-03-04T10:01:00Z");
        expect(box.ok(["inbox", "ack"])).toBe(
            "acknowledged 1 inbox item; 1 newer inbox item not shown yet, still unread",
        );
        expect(items(box, "--unseen").map((item) => item.title)).toEqual(["arrived after"]);
    });

    test("ack with nothing shown acknowledges nothing", () => {
        const box = sandbox();
        deliver(box, "m2", "never listed", "2026-03-04T10:00:00Z");
        expect(box.ok(["inbox", "ack"])).toBe(
            "acknowledged 0 inbox items; 1 newer inbox item not shown yet, still unread",
        );
        expect(items(box, "--unseen")).toHaveLength(1);
    });

    test("ack --through covers exactly the given stamp and rejects anything but a stamp", () => {
        const box = sandbox();
        deliver(box, "m2", "one", "2026-03-04T10:00:00Z");
        deliver(box, "m2", "two", "2026-03-04T10:01:00Z");
        const [first] = items(box);
        expect(box.ok(["inbox", "ack", "--through", first?.stamp ?? ""])).toBe(
            "acknowledged 1 inbox item; 1 newer inbox item not shown yet, still unread",
        );
        expect(items(box, "--unseen").map((item) => item.title)).toEqual(["two"]);
        const bad = box.toli(["inbox", "ack", "--through", "yesterday"]);
        expect(bad.code).toBe(1);
        expect(bad.stderr).toContain("--through takes an item stamp");
    });

    test("an item written into data/inbox without a stamp in its name takes its file time and can be acked", () => {
        const box = sandbox();
        deliver(box, "m2", "stamped", "2026-03-04T10:00:00Z");
        const handWritten = join(box.root, "data", "inbox", "ayush-retest-ask.md");
        writeFileSync(handWritten, "# retest ask\n\nplease retest\n");
        const written = new Date("2026-03-04T10:01:00Z");
        utimesSync(handWritten, written, written);
        deliver(box, "m2", "later", "2026-03-04T10:02:00Z");
        const listed = items(box);
        expect(listed.map((item) => [item.from, item.title, item.stamp])).toEqual([
            ["m2", "stamped", "2026-03-04T10-00-00-000Z"],
            ["unknown", "retest ask", "2026-03-04T10-01-00-000Z"],
            ["m2", "later", "2026-03-04T10-02-00-000Z"],
        ]);
        expect(box.ok(["inbox", "ack", "--through", "2026-03-04T10-01-00-000Z"])).toBe(
            "acknowledged 2 inbox items; 1 newer inbox item not shown yet, still unread",
        );
        expect(items(box, "--unseen").map((item) => item.title)).toEqual(["later"]);
        expect(box.ok(["inbox", "ack"])).toBe("acknowledged 1 inbox item");
        expect(items(box, "--unseen")).toEqual([]);
    });

    test("two deliveries in the same millisecond from one sender both survive", () => {
        const box = sandbox();
        const first = deliver(box, "m2", "a", "2026-03-04T10:00:00.000Z", "body a");
        const second = deliver(box, "m2", "b", "2026-03-04T10:00:00.000Z", "body b");
        expect(first).not.toBe(second);
        expect(items(box).map((item) => item.title)).toEqual(["a", "b"]);
        expect(readFileSync(first, "utf8")).toContain("body a");
    });

    test("add rejects a missing title, an empty body, and an unsafe sender name", () => {
        const box = sandbox();
        expect(box.toli(["inbox", "add", "--from", "m2"], { stdin: "x" }).stderr).toContain("--title");
        expect(box.toli(["inbox", "add", "--from", "m2", "--title", "t"], { stdin: "  \n" }).stderr).toContain(
            "body on stdin",
        );
        expect(box.toli(["inbox", "add", "--from", "../etc", "--title", "t"], { stdin: "x" }).code).toBe(1);
        expect(box.ok(["inbox", "list"])).toBe("inbox: empty");
    });
});
