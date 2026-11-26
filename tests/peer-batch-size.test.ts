// A backlog of long messages to a paired peer (docs/peers.md "Delivery"): a flush sends batches that fit the listener's
// 512 KiB request limit, so a queue of 64 KB messages is delivered whole, in order, instead of every batch being
// refused as one oversize request.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

function arrived(box: PeerBox): string[] {
    const dir = join(box.box.root, "data", "inbox");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .sort()
        .map((file) => readFileSync(join(dir, file), "utf8"));
}

describe("a backlog of long messages", () => {
    test("is delivered in batches under the request limit, every message once and in order", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const port = freePort();
        pin(alpha.box, [{ name: "beta", identity: beta, cert: beta.cert, addrs: [`127.0.0.1:${port}`] }]);
        pin(beta.box, [{ name: "alpha", identity: alpha, cert: alpha.cert, addrs: [] }]);
        // Twelve messages of about 60 KB: 720 KB in all, well over one 512 KiB request.
        const count = 12;
        for (let index = 0; index < count; index++) {
            const sent = alpha.box.toli(["talk", "beta", `part ${index} ${"x".repeat(60_000)}`]);
            expect(sent.code).toBe(0);
            expect(sent.stdout).toContain("queued for beta");
        }
        running.push(await serve(beta, { TOLI_PEER_PORT: String(port) }));
        expect(alpha.box.ok(["peer", "flush", "beta"])).toBe(`beta: sent ${count}`);
        // A batch of more than five messages also posts one header item (how many, how long they waited): not counted.
        const parts = arrived(beta).filter((text) => /part \d+ x/.test(text));
        expect(parts).toHaveLength(count);
        expect(parts.map((text) => /part (\d+) x/.exec(text)?.[1])).toEqual(
            Array.from({ length: count }, (_, index) => String(index)),
        );
    });
});
