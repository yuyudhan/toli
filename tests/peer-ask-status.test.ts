// `bin/toli peer ask <peer> status` never crashes (T3012): a peer that is offline, one whose TLS handshake never
// completes, and one that answers with something other than its resources report each give one clear line and a
// non-zero exit, never a stack trace.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { remoteSnapshot } from "./fleet-fixture.ts";
import { type PeerBox, peerBox, pin } from "./peer-fixture.ts";

const stops: Array<() => void> = [];
afterEach(() => {
    for (const stop of stops.splice(0)) stop();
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

/** An HTTPS server holding `peer`'s own certificate (so the pin matches) that answers every request with `answer`. */
function answeringPort(peer: PeerBox, answer: () => Response): number {
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { cert: peer.cert, key: readFileSync(join(peer.box.root, "config", "peer", "tls.key"), "utf8") },
        fetch: answer,
    });
    stops.push(() => void server.stop(true));
    if (server.port === undefined) throw new Error("no server port");
    return server.port;
}

/** `alpha` with `beta` pinned at `addr`, allowed to ask its status. */
function askerOf(beta: PeerBox, addr: string): PeerBox {
    const alpha = peerBox("alpha");
    pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, addrs: [addr] }]);
    return alpha;
}

/**
 * Run `peer ask beta status` in `alpha` and return its one stderr line, after checking it failed without a trace. Run
 * asynchronously: the HTTPS servers above live in this process and must keep answering meanwhile.
 */
async function failedAsk(alpha: PeerBox): Promise<string> {
    const result = await alpha.box.toliAsync(["peer", "ask", "beta", "status"]);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    const lines = result.stderr.trimEnd().split("\n");
    expect(lines).toHaveLength(1);
    return lines[0] ?? "";
}

describe("peer ask status", () => {
    test("an offline peer is one line, not a stack trace", async () => {
        const beta = peerBox("beta");
        const alpha = askerOf(beta, `127.0.0.1:${freePort()}`);
        expect(await failedAsk(alpha)).toStartWith("toli: beta is offline: 127.0.0.1:");
    });

    // The handshake budget is 5 s (CONNECT_MS in src/peer/client.ts): the test waits for it to run out.
    test("a peer whose handshake never completes has timed out", async () => {
        const beta = peerBox("beta");
        const alpha = askerOf(beta, `127.0.0.1:${stallingPort()}`);
        expect(await failedAsk(alpha)).toStartWith("toli: beta timed out: 127.0.0.1:");
    }, 20_000);

    test("an answer that is not JSON is a bad answer", async () => {
        const beta = peerBox("beta");
        const port = answeringPort(beta, () => new Response("<html>hello</html>", { status: 200 }));
        const alpha = askerOf(beta, `127.0.0.1:${port}`);
        expect(await failedAsk(alpha)).toBe("toli: beta gave a bad answer: not a status report");
    });

    test("an error status without a JSON body is a bad answer naming the status", async () => {
        const beta = peerBox("beta");
        const port = answeringPort(beta, () => new Response("Bad Gateway", { status: 502 }));
        const alpha = askerOf(beta, `127.0.0.1:${port}`);
        expect(await failedAsk(alpha)).toBe("toli: beta gave a bad answer: HTTP 502");
    });

    // T828: the text said "runs 0 of 2" and a raw queue while native subagents held both slots there.
    test("names the peer's jawans, native subagents included, against its slots", async () => {
        const beta = peerBox("beta");
        const queue = { queued: 1, active: 2, held: 0, jawansRunning: 2, subagents: 2, jawansQueued: 0, depth: 3 };
        const status = remoteSnapshot("beta", {
            // On develop activeRuns counts run records only; the native subagents show in queue.subagents.
            activeRuns: 0,
            available: false,
            reasons: ["2 of 2 runs active (2 native subagents)"],
            queue,
        });
        const port = answeringPort(
            beta,
            () => new Response(status, { headers: { "content-type": "application/json" } }),
        );
        const alpha = askerOf(beta, `127.0.0.1:${port}`);
        const result = await alpha.box.toliAsync(["peer", "ask", "beta", "status"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain(
            "runs 0 of 2, jawans at cap 2/2 (2 native subagents): queue instead, queue 3 (1 queued, 2 running + 0 waiting; 2 active, 0 held)",
        );
        expect(result.stdout).toContain("why not: 2 of 2 runs active (2 native subagents)");
    });
});
