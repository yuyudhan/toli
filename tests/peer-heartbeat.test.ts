// The heartbeat (docs/peers.md "Heartbeat"): a round pings every paired peer over the signed HTTPS channel, a pong
// marks it up, missed rounds turn it degraded and then down, and the table in state/fleet/connectivity.json keeps all
// of it across processes. A refused connection (a live host whose toli is down) and a silence (network or host down)
// read differently.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
    type Attempt,
    type Connectivity,
    classifyFailure,
    DOWN_AFTER,
    type Evidence,
    heartbeatDown,
    nextLink,
    type PeerLink,
    readConnectivity,
    recordRound,
} from "../src/peer/connectivity.ts";
import { type PeerBox, peerBox, pin } from "./peer-fixture.ts";
import { type Listening, serve } from "./peer-serve-fixture.ts";

const T0 = new Date("2026-12-02T10:00:00.000Z");
const at = (minutes: number): Date => new Date(T0.getTime() + minutes * 60_000);

const PONG: Attempt = { ok: true, ms: 12, addr: "10.0.0.2:47123", pong: { version: "1.2.3" }, seen: {} };
const REFUSED: Attempt = { ok: false, kind: "refused", detail: "10.0.0.2:47123: connect ECONNREFUSED 10.0.0.2:47123" };
const ACTIVE: Evidence = { heardAt: null, seenBy: null, passive: false };

const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => {
    for (const stop of stops.splice(0)) await stop();
});

/** Run `fn` with `box` as the toli root of this process, as a command run there would see it. */
function inRoot<T>(box: PeerBox, fn: () => T): T {
    const saved = process.env.TOLI_ROOT;
    process.env.TOLI_ROOT = box.box.root;
    try {
        return fn();
    } finally {
        if (saved === undefined) delete process.env.TOLI_ROOT;
        else process.env.TOLI_ROOT = saved;
    }
}

/** Rounds of `attempts` in order, each a minute after the last, from no row at all. */
function rounds(attempts: Attempt[], evidence: Evidence = ACTIVE): PeerLink[] {
    const links: PeerLink[] = [];
    for (const [index, attempt] of attempts.entries()) links.push(nextLink(links.at(-1), attempt, evidence, at(index)));
    return links;
}

describe("classifying a failed ping", () => {
    test("a handshake that never completes is a timeout, a refused connection is a dead toli on a live host", () => {
        expect(classifyFailure("10.0.0.2:47123: no TLS handshake within 5 s")).toBe("timeout");
        expect(classifyFailure("10.0.0.2:47123: The operation timed out.")).toBe("timeout");
        expect(classifyFailure("10.0.0.2:47123: connect ECONNREFUSED 10.0.0.2:47123")).toBe("refused");
        expect(classifyFailure("10.0.0.2:47123: connect EHOSTUNREACH 10.0.0.2:47123")).toBe("unreachable");
        expect(classifyFailure("10.0.0.2:47123: self signed certificate in certificate chain")).toBe("tls");
        expect(classifyFailure("10.0.0.2:47123: read ECONNRESET")).toBe("reset");
    });

    test("one address refusing while stale ones time out still reads as a live host", () => {
        expect(
            classifyFailure(
                "10.0.0.9:47123: no TLS handshake within 5 s; 10.0.0.2:47123: connect ECONNREFUSED 10.0.0.2:47123",
            ),
        ).toBe("refused");
    });
});

describe("status transitions", () => {
    test("a pong is up; missed rounds are degraded, then down at the third; a pong brings it back", () => {
        const links = rounds([PONG, REFUSED, REFUSED, REFUSED, REFUSED, PONG]);
        expect(links.map((link) => link.status)).toEqual(["up", "degraded", "degraded", "down", "down", "up"]);
        expect(links.map((link) => link.misses)).toEqual([0, 1, 2, DOWN_AFTER, DOWN_AFTER + 1, 0]);
        // `since` moves only when the status does; the last pong and its round trip stay through the misses.
        expect(links.map((link) => link.since)).toEqual([
            at(0).toISOString(),
            at(1).toISOString(),
            at(1).toISOString(),
            at(3).toISOString(),
            at(3).toISOString(),
            at(5).toISOString(),
        ]);
        expect(links[4]?.lastSeenAt).toBe(at(0).toISOString());
        expect(links[4]?.rttMs).toBe(12);
        expect(links[4]?.lastError?.kind).toBe("refused");
        expect(links[5]?.lastError).toBeNull();
        expect(links[5]?.pong?.version).toBe("1.2.3");
    });

    test("a listener that answers with an error is degraded, never down", () => {
        const auth: Attempt = { ok: false, kind: "auth", detail: "10.0.0.2:47123: unknown peer key" };
        expect(rounds([auth, auth, auth, auth]).map((link) => link.status)).toEqual([
            "degraded",
            "degraded",
            "degraded",
            "degraded",
        ]);
    });

    test("a peer this machine never connects to is up while it keeps reaching this machine", () => {
        const passive: Attempt = { ok: false, kind: "no-address", detail: "no address here" };
        const heard = { heardAt: at(3).getTime() - 30_000, seenBy: null, passive: true };
        const links = rounds([passive, passive, passive, passive], heard);
        expect(links.map((link) => link.status)).toEqual(["up", "up", "up", "up"]);
        expect(links.at(-1)?.misses).toBe(0);
        // Silent for longer than HEARD_MS: it counts misses like any other.
        const silent = rounds([passive, passive, passive], { heardAt: null, seenBy: null, passive: true });
        expect(silent.map((link) => link.status)).toEqual(["degraded", "degraded", "down"]);
    });

    test("a peer that reaches this machine but not the other way is degraded, and another peer's sighting is kept", () => {
        const seenBy = { machine: "gamma", at: at(4).toISOString() };
        const links = rounds([REFUSED, REFUSED, REFUSED, REFUSED, REFUSED], {
            heardAt: null,
            seenBy,
            passive: false,
        });
        expect(links.at(-1)?.status).toBe("degraded");
        expect(links.at(-1)?.seenBy).toEqual(seenBy);
    });
});

describe("the table on disk", () => {
    test("a round's rows survive in state/fleet/connectivity.json; a full round drops unpaired peers", () => {
        const box = peerBox("alpha");
        inRoot(box, () => {
            const results = [
                { name: "beta", attempt: PONG, passive: false },
                { name: "gamma", attempt: REFUSED, passive: false },
            ];
            expect(recordRound("alpha", results, {}, at(0))).toEqual([
                "beta new -> up",
                "gamma new -> degraded: toli service down on a live host (connection refused)",
            ]);
            recordRound("alpha", [{ name: "gamma", attempt: REFUSED, passive: false }], {}, at(1), true);
            const partial = readConnectivity();
            expect(Object.keys(partial.peers).sort()).toEqual(["beta", "gamma"]);
            expect(partial.peers.gamma?.misses).toBe(2);
            recordRound("alpha", [{ name: "gamma", attempt: REFUSED, passive: false }], {}, at(2));
        });
        const file = join(box.box.root, "state", "fleet", "connectivity.json");
        const saved = JSON.parse(readFileSync(file, "utf8")) as Connectivity;
        expect(saved.machine).toBe("alpha");
        expect(saved.updatedAt).toBe(at(2).toISOString());
        expect(Object.keys(saved.peers)).toEqual(["gamma"]);
        expect(saved.peers.gamma?.status).toBe("down");
        expect(saved.peers.gamma?.lastError?.kind).toBe("refused");
    });

    test("the fleet probes trust a down row only while it is fresh", () => {
        const box = peerBox("alpha");
        inRoot(box, () => {
            for (const minute of [0, 1, 2])
                recordRound("alpha", [{ name: "gamma", attempt: REFUSED, passive: false }], {}, at(minute));
            expect(heartbeatDown("gamma", at(3))).toStartWith(
                "toli service down on a live host (connection refused) (heartbeat: 3 missed in a row",
            );
            expect(heartbeatDown("gamma", at(13))).toBeNull();
            expect(heartbeatDown("beta", at(3))).toBeNull();
        });
    });
});

/** A port nothing listens on right now. */
function freePort(): number {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    const port = server.port;
    server.stop(true);
    return port;
}

/** A port that accepts connections and never starts a TLS handshake on them. */
function stallingPort(): number {
    const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
    stops.push(() => server.stop(true));
    return server.port;
}

/** `beta` pinning `alpha` at `addr`, and `alpha` pinning `beta` (no address: it only takes beta's pings). */
function pair(alpha: PeerBox, beta: PeerBox, addr: string): void {
    pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, addrs: [] }]);
    pin(beta.box, [{ name: alpha.name, identity: alpha, cert: alpha.cert, addrs: [addr] }]);
}

async function ping(box: PeerBox): Promise<string> {
    const result = await box.box.toliAsync(["peer", "ping"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    return result.stdout;
}

function linkOf(box: PeerBox, peer: string): PeerLink | undefined {
    return inRoot(box, () => readConnectivity().peers[peer]);
}

describe("pinging a real listener", () => {
    test("a pong carries the peer's version and load, the listener records the ping, and a stopped listener is refused", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const listening: Listening = await serve(alpha);
        stops.push(() => listening.stop());
        pair(alpha, beta, `127.0.0.1:${listening.port}`);

        const first = await ping(beta);
        expect(first).toContain("changed: alpha new -> up");
        expect(first).toMatch(/^alpha\s+up\s/m);
        const manifest: { version: string } = JSON.parse(readFileSync("package.json", "utf8"));
        const version = manifest.version;
        const up = linkOf(beta, "alpha");
        expect(up?.status).toBe("up");
        expect(up?.pong?.version).toBe(version);
        expect(typeof up?.pong?.cpus).toBe("number");
        expect(up?.addr).toBe(`127.0.0.1:${listening.port}`);
        // The listener's side: beta pinged it.
        const heard = join(alpha.box.root, "state", "fleet", "connectivity.json");
        expect(existsSync(heard)).toBe(true);
        expect(linkOf(alpha, "beta")?.heardAt).toBeString();

        await listening.stop();
        expect(await ping(beta)).toContain("changed: alpha up -> degraded: toli service down on a live host");
        await ping(beta);
        const third = await ping(beta);
        expect(third).toContain("changed: alpha degraded -> down");
        const down = linkOf(beta, "alpha");
        expect(down?.lastError?.kind).toBe("refused");
        expect(down?.misses).toBe(3);
        expect(down?.lastSeenAt).toBe(up?.lastSeenAt ?? "");

        // `fleet connectivity` reads the same table without pinging anyone.
        const table = beta.box.ok(["fleet", "connectivity"]);
        expect(table).toMatch(/^alpha\s+down\s/m);
        expect(table).toContain("toli service down on a live host (connection refused)");
    }, 60_000);

    test("a peer whose handshake never completes is a network or host down, not a dead toli", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        pair(alpha, beta, `127.0.0.1:${stallingPort()}`);
        await ping(beta);
        const link = linkOf(beta, "alpha");
        expect(link?.status).toBe("degraded");
        expect(link?.lastError?.kind).toBe("timeout");
        expect(beta.box.ok(["fleet", "connectivity"])).toContain("network or host down (no answer)");
    }, 30_000);

    test("a peer with no listener at its only address is refused", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        pair(alpha, beta, `127.0.0.1:${freePort()}`);
        await ping(beta);
        expect(linkOf(beta, "alpha")?.lastError?.kind).toBe("refused");
    }, 30_000);

    test("a listener from before the heartbeat (404) is up", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            tls: { cert: alpha.cert, key: readFileSync(join(alpha.box.root, "config", "peer", "tls.key"), "utf8") },
            fetch: () => Response.json({ error: "not found" }, { status: 404 }),
        });
        stops.push(() => void server.stop(true));
        pair(alpha, beta, `127.0.0.1:${server.port}`);
        await ping(beta);
        expect(linkOf(beta, "alpha")?.status).toBe("up");
    }, 30_000);
});
