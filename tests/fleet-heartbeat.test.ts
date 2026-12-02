// The fleet probes read the heartbeat's table (docs/peers.md "Heartbeat"): a paired fleet machine whose fresh row is
// `down` is neither asked over HTTPS nor probed over ssh, and its row in `fleet status` and `fleet queues` gives the
// heartbeat's diagnosis. A row no round refreshed for 10 minutes is ignored and the machine is probed as before.
import { describe, expect, test } from "bun:test";
import { type Attempt, recordRound } from "../src/peer/connectivity.ts";
import { ENV, fleet, remoteSnapshot, sshLog } from "./fleet-fixture.ts";
import type { Sandbox } from "./helpers.ts";
import { pin, sender } from "./peer-fixture.ts";

const T0 = Date.parse("2026-12-02T10:00:00.000Z");
const at = (minutes: number): Date => new Date(T0 + minutes * 60_000);

const REFUSED: Attempt = { ok: false, kind: "refused", detail: "127.0.0.1:9: connect ECONNREFUSED 127.0.0.1:9" };

type Entry = { machine: string; reachable: boolean; reasons: string[] };

/** m1's fleet with m3 also a paired peer, and three refused heartbeat rounds for it, a minute apart from T0. */
function fleetWithDownPeer(): Sandbox {
    const box = fleet(remoteSnapshot("m2"));
    pin(box, [{ name: "m3", identity: sender(), addrs: ["127.0.0.1:9"] }]);
    const saved = process.env.TOLI_ROOT;
    process.env.TOLI_ROOT = box.root;
    try {
        for (const minute of [0, 1, 2])
            recordRound("m1", [{ name: "m3", attempt: REFUSED, passive: false }], {}, at(minute));
    } finally {
        if (saved === undefined) delete process.env.TOLI_ROOT;
        else process.env.TOLI_ROOT = saved;
    }
    return box;
}

function m3Probes(box: Sandbox): number {
    return sshLog(box)
        .split("\n")
        .filter((line) => line.includes("host3")).length;
}

function m3Row(box: Sandbox, now: Date): Entry | undefined {
    const entries = JSON.parse(box.ok(["fleet", "status", "--json"], { env: ENV, now: now.toISOString() })) as Entry[];
    return entries.find((entry) => entry.machine === "m3");
}

describe("fleet probes and the heartbeat", () => {
    test("a peer the heartbeat found down is not probed, and its row says why", () => {
        const box = fleetWithDownPeer();
        const row = m3Row(box, at(3));
        expect(row?.reachable).toBe(false);
        expect(row?.reasons[0]).toStartWith(
            "unreachable: toli service down on a live host (connection refused) (heartbeat: 3 missed in a row",
        );
        expect(m3Probes(box)).toBe(0);
        const now = at(3).toISOString();
        expect(box.ok(["fleet", "queues"], { env: ENV, now })).toContain(
            "m3: unreachable: toli service down on a live host",
        );
        expect(box.ok(["fleet", "status"], { env: ENV, now })).toContain(
            "heartbeat: 1 down (bin/toli fleet connectivity)",
        );
        expect(m3Probes(box)).toBe(0);
    });

    test("a stale row is ignored: the machine is probed as before", () => {
        const box = fleetWithDownPeer();
        const row = m3Row(box, at(13));
        expect(row?.reasons[0]).not.toContain("heartbeat");
        expect(m3Probes(box)).toBe(1);
    });
});
