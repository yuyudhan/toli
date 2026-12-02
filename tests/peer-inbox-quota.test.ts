// The daily inbox quota per paired peer (src/peer/inbox-quota.ts, docs/peers.md "The envelope"): a peer may add at
// most `peer.inboxBytesPerDay` bytes (title and body of every message it sends) here per UTC day. The message that
// crosses it is refused with 429 and a reason naming the quota, the ones before it stay, the lead gets one alert per
// peer per day, another peer's messages are unaffected, the count survives a restart (each `peer apply` is a fresh
// process) and starts again at 00:00 UTC.
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Envelope, Receipt } from "../src/peer/envelope.ts";
import type { Identity } from "../src/peer/identity.ts";
import type { Sandbox } from "./helpers.ts";
import { envelope, type PeerBox, peerBox, pin, resign, sender } from "./peer-fixture.ts";

const QUOTA = 1000;

function setQuota(box: Sandbox, bytes: number): void {
    const file = join(box.root, "config", "machine.json");
    const machine = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    const peer = typeof machine.peer === "object" && machine.peer !== null ? machine.peer : {};
    machine.peer = { ...peer, inboxBytesPerDay: bytes };
    writeFileSync(file, JSON.stringify(machine, null, 4));
}

/** A 401-byte message (1-byte title, 400-byte body) from `identity`, signed as sent at `at`. */
function message(identity: Identity, from: string, recv: PeerBox, at: string): Envelope {
    return resign(identity, envelope(identity, from, recv.fingerprint, { title: "t", body: "b".repeat(400) }), {
        sentAt: Date.parse(at),
    });
}

/** `peer apply` with the receiver's clock pinned to `at`: one fresh process, as after a restart. */
function applyAt(box: Sandbox, envelopes: Envelope[], at: string): Receipt[] {
    const result = box.toli(["peer", "apply"], { stdin: JSON.stringify({ envelopes }), now: at });
    if (result.code !== 0) throw new Error(`peer apply exited ${result.code}: ${result.stderr}${result.stdout}`);
    return (JSON.parse(result.stdout) as { receipts: Receipt[] }).receipts;
}

function inboxFrom(root: string, from: string): string[] {
    const dir = join(root, "data", "inbox");
    return readdirSync(dir)
        .filter((file) => file.endsWith(`-${from}.md`))
        .map((file) => readFileSync(join(dir, file), "utf8"));
}

describe("the daily inbox quota of a paired peer", () => {
    test("the message crossing it is refused with one alert, per peer, kept over a restart, reset next UTC day", () => {
        const recv = peerBox("recv");
        const alice = sender();
        const bob = sender();
        pin(recv.box, [
            { name: "alice", identity: alice },
            { name: "bob", identity: bob },
        ]);
        setQuota(recv.box, QUOTA);
        const day1 = "2026-03-01T10:00:00.000Z";

        const first = applyAt(
            recv.box,
            [
                message(alice, "alice", recv, day1),
                message(alice, "alice", recv, day1),
                message(alice, "alice", recv, day1),
            ],
            day1,
        );
        expect(first.map((receipt) => receipt.status)).toEqual(["applied", "applied", "refused"]);
        expect(first[2]?.code).toBe(429);
        expect(first[2]?.reason).toContain("daily inbox quota");
        expect(first[2]?.reason).toContain(String(QUOTA));
        expect(inboxFrom(recv.box.root, "alice")).toHaveLength(2);

        // A fresh process (a restart) still counts alice's 802 bytes; bob has a quota of his own.
        const later = "2026-03-01T23:59:00.000Z";
        const second = applyAt(
            recv.box,
            [message(alice, "alice", recv, later), message(bob, "bob", recv, later), message(bob, "bob", recv, later)],
            later,
        );
        expect(second.map((receipt) => receipt.status)).toEqual(["refused", "applied", "applied"]);
        expect(second[0]?.code).toBe(429);
        expect(inboxFrom(recv.box.root, "alice")).toHaveLength(2);
        expect(inboxFrom(recv.box.root, "bob")).toHaveLength(2);

        const alerts = inboxFrom(recv.box.root, "recv").filter((text) => text.includes("daily inbox quota"));
        expect(alerts).toHaveLength(1);
        expect(alerts[0]).toContain("alice");

        // 00:00 UTC: alice's count starts again.
        const day2 = "2026-03-02T00:00:30.000Z";
        const third = applyAt(recv.box, [message(alice, "alice", recv, day2)], day2);
        expect(third.map((receipt) => receipt.status)).toEqual(["applied"]);
        expect(inboxFrom(recv.box.root, "alice")).toHaveLength(3);
    });
});
