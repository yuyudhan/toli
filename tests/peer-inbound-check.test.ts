import { describe, expect, test } from "bun:test";
import type { ListenerRecord } from "../src/peer/server.ts";
import { type Connect, inboundCheck, type ProbeOutcome, tcpConnect } from "../src/setup/peer-checks.ts";

function record(addrs: string[]): ListenerRecord {
    return {
        pid: 4242,
        port: 47123,
        addrs,
        startedAt: "2026-12-04T09:00:00.000Z",
        fingerprint: "ab".repeat(32),
        version: "0.7.6",
    };
}

/** A connect answering `outcomes[host]` (connected for any other host), logging every `host:port` it was asked for. */
function fakeConnect(outcomes: Record<string, ProbeOutcome>, asked: string[] = []): Connect {
    return async (host, port) => {
        asked.push(`${host}:${port}`);
        return outcomes[host] ?? { kind: "connected" };
    };
}

const open = () => null;

describe("inboundCheck", () => {
    test("a running listener one of its own non-loopback addresses refuses is a firewall warning", async () => {
        const asked: string[] = [];
        const check = await inboundCheck(
            record(["100.92.4.7:47123", "192.168.1.20:47123"]),
            fakeConnect({ "100.92.4.7": { kind: "refused", code: "ECONNREFUSED" } }, asked),
            open,
        );
        expect(asked.sort()).toEqual(["100.92.4.7:47123", "192.168.1.20:47123"]);
        expect(check?.level).toBe("warn");
        expect(check?.name).toBe("peer-inbound");
        expect(check?.detail).toContain("100.92.4.7:47123 refused it (ECONNREFUSED)");
        expect(check?.detail).toContain("inbound unreachable, probably a firewall");
        expect(check?.detail).not.toContain("192.168.1.20");
    });

    test("an OS firewall blocking the listener's Bun is a warning even when the self-probe connects", async () => {
        const check = await inboundCheck(
            record(["192.168.1.20:47123"]),
            fakeConnect({}),
            (bun) => `the macOS firewall blocks incoming connections to ${bun}`,
        );
        expect(check?.level).toBe("warn");
        expect(check?.detail).toContain("the macOS firewall blocks incoming connections to");
        expect(check?.detail).toContain("inbound unreachable, probably a firewall");
    });

    test("every address answering is ok", async () => {
        const check = await inboundCheck(record(["100.92.4.7:47123", "[fd00::7]:47123"]), fakeConnect({}), open);
        expect(check).toEqual({
            level: "ok",
            name: "peer-inbound",
            detail: "reachable on 100.92.4.7:47123, [fd00::7]:47123",
        });
    });

    test("an address that never answers locally (a userspace VPN) is no alarm", async () => {
        const check = await inboundCheck(
            record(["100.92.4.7:47123", "192.168.1.20:47123"]),
            fakeConnect({ "100.92.4.7": { kind: "silent" } }),
            open,
        );
        expect(check?.level).toBe("ok");
        expect(check?.detail).toContain("reachable on 192.168.1.20:47123");
        expect(check?.detail).toContain("100.92.4.7:47123 not provable from this machine");
    });

    test("no non-loopback address skips the probe", async () => {
        const asked: string[] = [];
        expect(await inboundCheck(record([]), fakeConnect({}, asked), open)).toBeNull();
        expect(await inboundCheck(record(["127.0.0.1:47123", "[::1]:47123"]), fakeConnect({}, asked), open)).toBeNull();
        expect(asked).toEqual([]);
    });
});

describe("tcpConnect", () => {
    test("connects to a listening port and reports the refusal of a closed one", async () => {
        const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
        const port = server.port;
        expect(await tcpConnect("127.0.0.1", port, 2_000)).toEqual({ kind: "connected" });
        server.stop(true);
        expect(await tcpConnect("127.0.0.1", port, 2_000)).toEqual({ kind: "refused", code: "ECONNREFUSED" });
    });
});
