// doctor never hangs (T1339): each section runs under a time limit and one that never finishes is reported as timed
// out while the rest still run; and the peer client never leaves its connection probe half-open, which kept every
// command that reached a peer behind a resetting firewall alive for good.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { postPeer, Unreachable } from "../src/peer/client.ts";
import type { Peer } from "../src/peer/store.ts";
import { sandbox, withSystemd } from "./helpers.ts";

// doctor runs real checks as subprocesses, and the probe waits out the client's 5 s handshake limit: both pass Bun's 5 s
// default, the more so on a loaded machine.
setDefaultTimeout(60_000);

/** Writes a half-closed probe takes without a reset; a fully closed one draws its reset within the first two. */
const HALF_OPEN_WRITES = 20;

describe("doctor time limits", () => {
    test("a check that never returns is marked timed out and doctor still finishes", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const systemd = withSystemd(box);
        // `systemctl --user is-active toli-lead.service` never answers in time; every other call works as usual.
        box.stub(
            "systemctl",
            `if [ "$2" = is-active ] && [ "$3" = toli-lead.service ]; then exec sleep 30; fi
case "$2" in is-active) echo inactive; exit 3 ;; esac`,
        );
        const started = Date.now();
        const result = box.toli(["doctor"], { env: { ...systemd.env, TOLI_DOCTOR_CHECK_MS: "3000" } });
        expect(Date.now() - started).toBeLessThan(25_000);
        const lines = result.stdout.trimEnd().split("\n");
        expect(lines).toContain("warn lead timed out after 3 s: the check never finished and was stopped");
        expect(lines.some((line) => line.startsWith("warn scheduler "))).toBe(true);
    });
});

describe("peer client connection probe", () => {
    test("closes its probe connection fully, even when the peer never closes its side", async () => {
        const { promise: probeClosed, resolve: closed } = Promise.withResolvers<boolean>();
        let connections = 0;
        // The first connection is the probe: kept open from this side after the client's FIN, as a peer behind a
        // firewall that drops the reset does. Its bytes (the client's TLS hello) are read and dropped, or the client's
        // FIN would wait behind them unseen. Writing to it once the client is gone draws a reset that closes it within
        // a write or two; a client that only half-closed takes every write and the connection stays up. Counting
        // writes rather than wall time keeps the bound the same on a loaded machine. Later connections (the HTTPS
        // request) are reset at once.
        const server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
            connections += 1;
            if (connections > 1) {
                socket.resetAndDestroy();
                return;
            }
            socket.on("error", () => undefined);
            socket.resume();
            socket.once("close", () => closed(true));
            socket.once("end", () => {
                let writes = 0;
                const poke = setInterval(() => {
                    if (writes === HALF_OPEN_WRITES) {
                        closed(false);
                        socket.destroy();
                        return;
                    }
                    writes += 1;
                    socket.write("x");
                }, 50);
                socket.once("close", () => clearInterval(poke));
            });
        });
        const { promise: listening, resolve: listened } = Promise.withResolvers<void>();
        server.once("listening", listened);
        server.listen(0, "127.0.0.1");
        await listening;
        const address = server.address();
        if (address === null || typeof address === "string") throw new Error("no server port");
        const peer: Peer = {
            name: "stuck",
            key: "",
            fingerprint: "",
            cert: "",
            certSig: "",
            addrs: [`127.0.0.1:${address.port}`],
            allow: [],
            pairedAt: "",
            pairedBy: "owner",
            status: "active",
        };
        try {
            const failure = await postPeer(peer, "/v1/status", {}).then(
                () => null,
                (error: unknown) => error,
            );
            expect(failure).toBeInstanceOf(Unreachable);
            expect(await probeClosed).toBe(true);
        } finally {
            server.close();
        }
    });
});
