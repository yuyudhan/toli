// Listing the outbox while a sender finishes (T1504): a claimed file that disappears between the listing and its
// read was sent, so `outbox list` leaves it out instead of failing; a file that is there but unreadable still fails.
import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { type Sending, sendingItems } from "../src/jobs/outbox-queue.ts";
import { inProcess, tempDir } from "./helpers.ts";

/** A TOLI_ROOT whose outbox holds `files` (name → contents), each claimed or queued as its name says. */
function outboxWith(files: Record<string, string>): { root: string; outbox: string } {
    const root = tempDir("outbox-race");
    const outbox = join(root, "state", "outbox");
    fs.mkdirSync(outbox, { recursive: true });
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(join(outbox, name), text);
    return { root, outbox };
}

const item = (title: string, queuedAt: number): string =>
    JSON.stringify({ from: "alpha", title, body: "{}", queuedAt });

describe("sendingItems while a sender finishes", () => {
    test("a claim removed after the listing and before its read is left out", () => {
        const done = `done.json.sending-${process.pid}`;
        const held = `held.json.sending-${process.pid}`;
        const { root, outbox } = outboxWith({ [done]: item("sent meanwhile", 1), [held]: item("still sending", 2) });
        const read = fs.readFileSync;
        // The sender deletes its claim the moment the lister goes to read it.
        const spy = spyOn(fs, "readFileSync").mockImplementation(((path: fs.PathOrFileDescriptor, options?: never) => {
            if (path === join(outbox, done)) fs.rmSync(path);
            return read(path, options);
        }) as typeof fs.readFileSync);
        let listed: Sending[] = [];
        try {
            inProcess(root, () => {
                listed = sendingItems();
            });
        } finally {
            spy.mockRestore();
        }
        expect(listed.map(({ file, item: { title }, pid }) => [file, title, pid])).toEqual([
            ["held.json", "still sending", process.pid],
        ]);
    });

    test("a claim that is there but not JSON still fails the listing", () => {
        const { root } = outboxWith({ [`bad.json.sending-${process.pid}`]: "{not json" });
        expect(() => inProcess(root, () => sendingItems())).toThrow("is not valid JSON");
    });
});
