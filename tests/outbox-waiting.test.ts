// What waits for an unreachable peer (docs/peers.md "The queue"): `peer list` and `peer status` show each peer's
// waiting messages with their failed tries, last error and next try; past the stale threshold the waiting alert
// escalates once and the daily reminders stop, and the items are flagged stale wherever they are listed.
import { afterEach, describe, expect, test } from "bun:test";
import { postWaitingAlerts, STALE_DAYS, waitingLines } from "../src/jobs/outbox-admin.ts";
import { inProcess } from "./helpers.ts";
import { type PeerBox, peerBox, pin } from "./peer-fixture.ts";
import { type Listening, serve } from "./peer-serve-fixture.ts";

const running: Listening[] = [];
afterEach(async () => {
    for (const listening of running.splice(0)) await listening.stop();
});

/** A port nothing listens on right now. */
function freePort(): number {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = server.port;
    server.stop(true);
    return port;
}

function link(a: PeerBox, b: PeerBox, bAddr: string): void {
    pin(a.box, [{ name: b.name, identity: b, cert: b.cert, addrs: [bAddr] }]);
    pin(b.box, [{ name: a.name, identity: a, cert: a.cert, addrs: [] }]);
}

type Waiting = {
    count: number;
    oldestAt: string;
    stale: boolean;
    failures: number;
    lastError: string | null;
    lastTryAt: string | null;
    next: string;
};
type Listed = { name: string; waiting: Waiting | null };

function listed(box: PeerBox, name: string, now?: string): Listed | undefined {
    const rows = JSON.parse(box.box.ok(["peer", "list", "--json"], now === undefined ? {} : { now })) as Listed[];
    return rows.find((row) => row.name === name);
}

const at = (hours: number) => new Date(Date.now() + hours * 60 * 60_000).toISOString();

describe("an unreachable peer's waiting messages", () => {
    test("peer list and peer status show the count, failed tries, last error and next try; delivery clears them", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const port = freePort();
        link(alpha, beta, `127.0.0.1:${port}`);
        expect(alpha.box.ok(["talk", "beta", "are you there?"])).toContain("queued for beta");
        expect(alpha.box.toli(["peer", "flush", "beta"]).code).toBe(0);
        const waiting = listed(alpha, "beta")?.waiting;
        expect(waiting).toMatchObject({ count: 1, stale: false, next: "each minute's tick, and its announce" });
        expect(waiting?.failures).toBe(2);
        expect(waiting?.lastError).toEqual(expect.any(String));
        expect(alpha.box.ok(["peer", "list"])).toContain("waiting 1 (oldest 0 min, 2 failed tries");
        expect(alpha.box.ok(["peer", "status"])).toContain("waiting for beta: 1 message, oldest 0 min, 2 failed tries");

        const listening = await serve(beta, { TOLI_PEER_PORT: String(port) });
        running.push(listening);
        expect(alpha.box.ok(["peer", "flush", "beta"])).toBe("beta: sent 1");
        expect(listed(alpha, "beta")?.waiting).toBeNull();
        expect(alpha.box.ok(["peer", "status"])).not.toContain("waiting for beta");
    });

    test("past the stale threshold the alert escalates once, then the daily reminders stop", () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        link(alpha, beta, `127.0.0.1:${freePort()}`);
        alpha.box.ok(["talk", "beta", "are you there?"]);
        const alerts = (hours: number) => {
            let posted: string[] = [];
            inProcess(
                alpha.box.root,
                () => {
                    posted = postWaitingAlerts();
                },
                { TOLI_NOW: at(hours) },
            );
            return posted;
        };
        expect(STALE_DAYS).toBe(3);
        expect(alerts(1.5)).toEqual(["1 message to beta waiting 2 h"]);
        expect(alerts(25)).toEqual(["1 message to beta waiting 25 h"]);
        expect(alerts(49)).toEqual(["1 message to beta waiting 2 d"]);
        expect(alerts(73)).toEqual(["escalated: 1 message to beta undelivered for 3 d"]);
        expect(alerts(97)).toEqual([]);
        expect(alerts(200)).toEqual([]);
    });

    test("an item past the stale threshold is flagged stale in outbox list, peer list and the waiting lines", () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        link(alpha, beta, `127.0.0.1:${freePort()}`);
        alpha.box.ok(["talk", "beta", "are you there?"]);
        const rows = (now: string) =>
            JSON.parse(alpha.box.ok(["outbox", "list", "--json"], { now })) as Array<{ stale: boolean }>;
        expect(rows(at(1)).map((row) => row.stale)).toEqual([false]);
        expect(rows(at(73)).map((row) => row.stale)).toEqual([true]);
        expect(alpha.box.ok(["outbox", "list"], { now: at(73) })).toContain("queued, stale");
        expect(listed(alpha, "beta", at(73))?.waiting?.stale).toBe(true);
        let lines: string[] = [];
        inProcess(
            alpha.box.root,
            () => {
                lines = waitingLines();
            },
            { TOLI_NOW: at(73) },
        );
        expect(lines).toEqual(["1 to beta, oldest 3 d, stale"]);
    });
});
