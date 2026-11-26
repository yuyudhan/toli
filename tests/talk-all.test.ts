// `bin/toli talk --all "<words>"`: one message to every active paired peer, each sent once, with one result line per
// peer, so a lead broadcasting a notice does not loop over `peer list` by hand.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PeerBox, peerBox, pin, sender } from "./peer-fixture.ts";

type Row = { to: string; kind: string; title: string };

function queued(box: PeerBox): Row[] {
    return JSON.parse(box.box.ok(["outbox", "list", "--json"])) as Row[];
}

/** m1 paired with m2 and m3 (no address, so each message waits for its pull), a revoked m4, and m1 pinned by mistake. */
function paired(): PeerBox {
    const box = peerBox("m1");
    pin(box.box, [
        { name: "m3", identity: sender() },
        { name: "m2", identity: sender() },
        { name: "m4", identity: sender(), status: "revoked" },
        { name: "m1", identity: sender() },
    ]);
    return box;
}

describe("talk --all", () => {
    test("sends once to every active paired peer, one result line each, never to a revoked one or itself", () => {
        const box = paired();
        const lines = box.box.ok(["talk", "--all", "the release is out"]).split("\n");
        expect(lines).toEqual([
            "m2: queued for m2, which pulls its messages from here every minute (it takes no inbound ssh)",
            "m3: queued for m3, which pulls its messages from here every minute (it takes no inbound ssh)",
            "2 of 2 paired peers sent or queued",
        ]);
        const rows = queued(box);
        expect(rows.map((row) => row.to).sort()).toEqual(["m2", "m3"]);
        expect(rows.every((row) => row.title === "message from m1")).toBe(true);
    });

    test("is refused without words, with a machine, or with --run; with no peer it says so", () => {
        const box = paired();
        expect(box.box.toli(["talk", "--all"]).stderr).toContain(
            'talk --all needs the words: bin/toli talk --all "<words>"',
        );
        expect(box.box.toli(["talk", "--all", "m2", "hello"]).stderr).toContain(
            'talk --all takes only the words: bin/toli talk --all "<words>"',
        );
        expect(box.box.toli(["talk", "--all", "--run", "j-20260101-000000-abcd", "hi"]).stderr).toContain(
            "talk --all goes to every peer's lead; --run names one machine's run",
        );
        expect(queued(box)).toEqual([]);
        const lonely = peerBox("m9");
        expect(lonely.box.toli(["talk", "--all", "anyone?"]).stderr).toContain(
            "talk --all: no active paired peer (bin/toli peer list)",
        );
    });

    test("names a peer whose introduced pin expired as not sent, sends the rest, and exits 1", () => {
        const box = paired();
        const file = join(box.box.root, "config", "peers.json");
        const peers = JSON.parse(readFileSync(file, "utf8")) as { peers: Array<{ name: string; notAfter?: string }> };
        for (const peer of peers.peers) if (peer.name === "m3") peer.notAfter = "2020-01-01T00:00:00.000Z";
        writeFileSync(file, JSON.stringify(peers));
        const run = box.box.toli(["talk", "--all", "hello"]);
        expect(run.code).toBe(1);
        const lines = run.stdout.trim().split("\n");
        expect(lines[0]).toStartWith("m2: queued for m2");
        expect(lines[1]).toStartWith("m3: not sent: its introduced pin expired");
        expect(lines[2]).toBe("1 of 2 paired peers sent or queued; 1 not sent (named above)");
        expect(queued(box).map((row) => row.to)).toEqual(["m2"]);
    });
});
