// What `bin/toli talk` does with long words (src/fleet/talk.ts, docs/sardars.md): to a paired peer a message may be as
// long as the peer's envelope takes (64 KB, src/peer/envelope.ts `bodyLimit("inbox")`): one over 16 KB (what a peer on
// toli v0.7.5 or before takes) goes with a warning, one over 64 KB is refused before it is queued, and a brief warns to
// use `delegate --brief`. A fleet machine reached over ssh has no envelope: its 4 KB warning stays (word-holds.test.ts).
import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { inbox, pair } from "./delegate-fixture.ts";
import { type PeerBox, peerBox, pin } from "./peer-fixture.ts";

const BRIEF = "TOLI_BRIEF v1 You are the independent verifier for task T766 (part 1/3).\n\nRead the diff.";

/** `alpha` pinned to an offline `beta`: whatever it sends waits in alpha's outbox. */
function offlinePair(): { alpha: PeerBox; queued(): number } {
    const alpha = peerBox("alpha");
    const beta = peerBox("beta");
    pin(alpha.box, [{ name: "beta", identity: beta, cert: beta.cert, addrs: ["127.0.0.1:9"] }]);
    const outbox = join(alpha.box.root, "state", "outbox");
    const queued = (): number => {
        try {
            return readdirSync(outbox).filter((file) => file.endsWith(".json")).length;
        } catch {
            return 0;
        }
    };
    return { alpha, queued };
}

describe("the size of a talk to a paired peer", () => {
    test("a brief warns to use delegate --brief; a feedback list over 16 KB goes with a warning naming older peers", () => {
        const { alpha, queued } = offlinePair();
        const sent = alpha.box.toli(["talk", "beta", BRIEF]);
        expect(sent.code).toBe(0);
        expect(sent.stderr).toContain("starts with TOLI_BRIEF");
        expect(sent.stderr).toContain('bin/toli delegate beta "<title>" --brief <file>');
        // A feedback list of a few KB (over the old 4 KB warning) is a message, not work: no warning.
        const list = alpha.box.toli(["talk", "beta", "status: all green. ".repeat(300)]);
        expect(list.code).toBe(0);
        expect(list.stderr).not.toContain("delegate");
        const before = queued();
        const long = alpha.box.toli(["talk", "beta", "status: all green. ".repeat(1000)]);
        expect(long.code).toBe(0);
        expect(long.stderr).toContain("over 16 KB");
        expect(long.stderr).toContain("toli v0.7.5 or before");
        expect(queued()).toBe(before + 1);
        expect(alpha.box.toli(["talk", "beta", "all green on app"]).stderr).not.toContain("delegate");
    });

    test("a message up to 64 KB is queued; one over 64 KB is refused before it is queued", () => {
        const { alpha, queued } = offlinePair();
        const near = alpha.box.toli(["talk", "beta", "x".repeat(64 * 1024 - 400)]);
        expect(near.code).toBe(0);
        expect(queued()).toBe(1);
        const huge = alpha.box.toli(["talk", "beta", "status: all green. ".repeat(3500)]);
        expect(huge.code).toBe(1);
        expect(huge.stderr).toContain("over 64 KB");
        expect(huge.stderr).toContain('bin/toli delegate beta "<title>" --brief <file>');
        expect(queued()).toBe(1);
    });
});

describe("the size of a talk to a machine reached over ssh", () => {
    test("it has no envelope limit: a message over 64 KB goes, with the 4 KB warning", () => {
        const { m1, m2 } = pair();
        const before = inbox(m1).length;
        const long = m2.toli(["talk", "m1", "status: all green. ".repeat(3500)]);
        expect(long.code).toBe(0);
        expect(long.stderr).toContain("over 4 KB");
        expect(long.stderr).not.toContain("over 64 KB");
        expect(inbox(m1)).toHaveLength(before + 1);
    });
});
