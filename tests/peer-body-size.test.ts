// The size of an envelope body a receiver takes (src/peer/envelope.ts `bodyLimit`, docs/peers.md "The envelope"): an
// `inbox` message (a `talk`) up to 64 KiB is applied whole; a larger one is refused with 413 before anything runs, and
// a refused one leaves no inbox item.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { applyIn, envelope, peerBox, pin, sender } from "./peer-fixture.ts";

function inboxFiles(root: string): string[] {
    try {
        return readdirSync(join(root, "data", "inbox")).sort();
    } catch {
        return [];
    }
}

describe("the body of a received inbox message", () => {
    test("up to 64 KiB is applied whole; a larger one is refused before anything runs", () => {
        const recv = peerBox("recv");
        const alice = sender();
        pin(recv.box, [{ name: "alice", identity: alice }]);
        // A long feedback list: well over the 16 KiB a message used to take.
        const long = "- a finding with what happened, how often and the workaround\n".repeat(640);
        const receipts = applyIn(recv.box, [
            envelope(alice, "alice", recv.fingerprint, { body: long }),
            envelope(alice, "alice", recv.fingerprint, { body: "x".repeat(64 * 1024 + 1) }),
        ]);
        expect(Buffer.byteLength(long)).toBeGreaterThan(32 * 1024);
        expect(receipts.map((receipt) => receipt.status)).toEqual(["applied", "refused"]);
        expect(receipts[1]?.reason).toBe("inbox body over 65536 bytes");
        expect(receipts[1]?.code).toBe(413);
        const [file] = inboxFiles(recv.box.root);
        expect(readFileSync(join(recv.box.root, "data", "inbox", file ?? ""), "utf8")).toContain(long.trim());
        expect(inboxFiles(recv.box.root)).toHaveLength(1);
    });

    test("a body of exactly 64 KiB is taken, and the delegation limit (256 KiB) is unchanged", () => {
        const recv = peerBox("recv");
        const alice = sender();
        pin(recv.box, [{ name: "alice", identity: alice }]);
        const receipts = applyIn(recv.box, [
            envelope(alice, "alice", recv.fingerprint, { body: "y".repeat(64 * 1024) }),
            envelope(alice, "alice", recv.fingerprint, { kind: "delegation", body: "z".repeat(256 * 1024 + 1) }),
        ]);
        expect(receipts[0]?.status).toBe("applied");
        expect(receipts[1]?.status).toBe("refused");
        expect(receipts[1]?.reason).toBe("delegation body over 262144 bytes");
    });
});
