// What waits for an unreachable peer (docs/peers.md "The queue"): `peer list` and `peer status` show each peer's
// waiting messages with their failed tries, last error and next try; past the stale threshold the waiting alert
// escalates once and the daily reminders stop, and the items are flagged stale wherever they are listed.
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
    lastPulledAt: string | null;
    next: string;
};
type Listed = { name: string; waiting: Waiting | null };

function listed(box: PeerBox, name: string, now?: string): Listed | undefined {
    const rows = JSON.parse(box.box.ok(["peer", "list", "--json"], now === undefined ? {} : { now })) as Listed[];
    return rows.find((row) => row.name === name);
}

const at = (hours: number) => new Date(Date.now() + hours * 60 * 60_000).toISOString();

/** What a process sending the item later puts back: a script run apart from the test, since `box.ok` blocks it. */
const RELEASE_LATER = "await Bun.sleep(1000); require('node:fs').renameSync(process.argv[1], process.argv[2]);";

/**
 * Claim `box`'s one queued item as a live process sending it would (the test runner's pid is alive), as a flush or an
 * announce does while it tries the peer. Returns the file, its claimed path and the call that puts it back.
 */
function claimQueued(box: PeerBox): { file: string; claimed: string; queued: string; release: () => void } {
    const dir = join(box.box.root, "state", "outbox");
    const [file] = readdirSync(dir).filter((entry) => entry.endsWith(".json"));
    if (file === undefined) throw new Error("nothing queued");
    const queued = join(dir, file);
    const claimed = `${queued}.sending-${process.pid}`;
    renameSync(queued, claimed);
    return { file, claimed, queued, release: () => renameSync(claimed, queued) };
}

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

    test("a send that reached nothing (another process holds the items) keeps the failed tries (T1407)", () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        link(alpha, beta, `127.0.0.1:${freePort()}`);
        alpha.box.ok(["talk", "beta", "are you there?"]);
        alpha.box.toli(["peer", "flush", "beta"]);
        expect(listed(alpha, "beta")?.waiting?.failures).toBe(2);
        const claim = claimQueued(alpha);
        alpha.box.toli(["peer", "flush", "beta"]);
        expect(listed(alpha, "beta")?.waiting).toMatchObject({ count: 1, failures: 2 });
        claim.release();
        expect(listed(alpha, "beta")?.waiting?.failures).toBe(2);
        expect(alpha.box.ok(["peer", "list"])).toContain("2 failed tries");
    });

    test("a peer HTTPS cannot reach is not said to pull its messages, and peer list says it never pulled (T1407)", () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        link(alpha, beta, `127.0.0.1:${freePort()}`);
        const said = alpha.box.ok(["talk", "beta", "are you there?"]);
        expect(said).not.toContain("pulls its messages");
        expect(said).toContain("queued for beta (unreachable); the minute tick retries");
        expect(listed(alpha, "beta")?.waiting?.lastPulledAt).toBeNull();
        expect(alpha.box.ok(["peer", "list"])).toContain("; never pulled here");
    });

    test("delegate to a paired peer outside the fleet list that HTTPS cannot reach never says it pulls (T1407)", () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        link(alpha, beta, `127.0.0.1:${freePort()}`);
        const brief = join(alpha.box.root, "brief.md");
        writeFileSync(brief, "TOLI_BRIEF v1\n# no-op\nReply done.\n");
        const said = alpha.box.ok(["delegate", "beta", "later", "--brief", brief]);
        expect(said).toMatch(/queued for beta \([^)]+\), not delivered yet: .*HTTPS: .+; the minute tick retries/);
        expect(said).not.toContain("pulls what is queued for it");
        expect(said).not.toContain("inbound: false in config/fleet.json");
    });

    test("outbox cancel waits for a send in flight instead of saying nothing is queued (T1407)", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        link(alpha, beta, `127.0.0.1:${freePort()}`);
        alpha.box.ok(["talk", "beta", "are you there?"]);
        const claim = claimQueued(alpha);
        const releaser = Bun.spawn([process.execPath, "-e", RELEASE_LATER, claim.claimed, claim.queued]);
        const id = claim.file.replace(/\.json$/, "");
        expect(alpha.box.ok(["outbox", "cancel", "--to", "beta"])).toBe(`cancelled 1 item: ${id}`);
        await releaser.exited;
        expect(JSON.parse(alpha.box.ok(["outbox", "list", "--json"]))).toEqual([]);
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
        // The escalation says how the route stands: beta neither answered nor ever pulled here (T1407).
        const [escalation] = (
            JSON.parse(alpha.box.ok(["inbox", "list", "--json"])) as Array<{ title: string; path: string }>
        )
            .filter((item) => item.title.startsWith("escalated:"))
            .map((item) => readFileSync(item.path, "utf8"));
        expect(escalation).toMatch(/Route: \d+ failed tr(y|ies) since .+, last: .+; beta never pulled here\./);
        expect(alerts(97)).toEqual([]);
        // A send in flight (the item claimed for a moment) still counts as waiting: no second escalation (T1407).
        const claim = claimQueued(alpha);
        expect(alerts(98)).toEqual([]);
        claim.release();
        expect(alerts(99)).toEqual([]);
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
