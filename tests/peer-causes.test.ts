// Peer diagnostics in words (T5042, Chirag's 26 Nov feedback #4/#5): a failed connection says its cause and the next
// step instead of a raw socket or TLS error (the raw error only with --verbose), `peer list` says whether each peer
// is reachable and when it was last seen instead of only "active", and `peer ask <peer> status` names the peer's
// open tasks with their titles, bounded and with secrets masked.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    parseStatusTasks,
    STATUS_TASKS_MAX,
    STATUS_TITLE_MAX,
    statusTasks,
    statusTasksText,
} from "../src/fleet/status-tasks.ts";
import { plainCause } from "../src/peer/cause.ts";
import type { Connectivity, PeerLink } from "../src/peer/connectivity.ts";
import type { Task } from "../src/records/backlog.ts";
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

describe("a connection error as a plain cause", () => {
    test("Chirag's TLS errors name an older toli and a changed certificate", () => {
        const dropped = plainCause(
            "100.92.1.5:47123: socket disconnected before secure TLS connection was established",
            "chirag-mac",
        );
        expect(dropped?.kind).toBe("old-version");
        expect(dropped?.next).toContain("bin/toli upgrade");
        const cert = plainCause("100.92.1.5:47123: unknown certificate verification error", "chirag-mac");
        expect(cert?.kind).toBe("certificate");
        expect(cert?.next).toContain("bin/toli peer remove chirag-mac");
    });

    test("a timeout or no route is a host asleep or off the network", () => {
        const cause = plainCause("100.92.1.5:47123 did not answer within 5 s", "beta");
        expect(cause?.kind).toBe("asleep");
        expect(cause?.cause).toContain("asleep");
        expect(plainCause("10.0.0.2:47123: connect EHOSTUNREACH 10.0.0.2:47123", "beta")?.kind).toBe("asleep");
    });

    test("a refused connection is a blocked port", () => {
        const cause = plainCause("10.0.0.2:47123: connect ECONNREFUSED 10.0.0.2:47123", "beta");
        expect(cause?.kind).toBe("port-blocked");
        expect(cause?.next).toContain("bin/toli peer listen on");
    });

    test("a listener that does not know this machine's key needs pairing again", () => {
        const cause = plainCause("10.0.0.2:47123: unknown peer key", "beta");
        expect(cause?.kind).toBe("needs-pairing");
        expect(cause?.next).toContain("bin/toli peer add");
    });

    test("one address refusing while another times out reads as a blocked port, the more telling cause", () => {
        expect(
            plainCause(
                "10.0.0.9:47123: no TLS handshake within 5 s; 10.0.0.2:47123: connect ECONNREFUSED 10.0.0.2:47123",
                "beta",
            )?.kind,
        ).toBe("port-blocked");
    });

    test("an error toli worded itself is left as it is", () => {
        expect(plainCause("beta's key is not the one pinned here (... shows ab, pinned cd): not paired", "beta")).toBe(
            null,
        );
    });

    test("peer add to a port nothing listens on says why in words, the raw error only with --verbose", () => {
        const alpha = peerBox("alpha");
        const target = `127.0.0.1:${freePort()}`;
        const plain = alpha.box.toli(["peer", "add", target]);
        expect(plain.code).toBe(1);
        expect(plain.stderr).toContain(`peer add ${target}: ${target} is up, but nothing accepts on toli's port`);
        expect(plain.stderr).toContain("next: on that machine: bin/toli peer status");
        expect(plain.stderr).toContain("(--verbose shows the raw error)");
        expect(plain.stderr).not.toContain("raw:");
        const verbose = alpha.box.toli(["peer", "add", target, "--verbose"]);
        expect(verbose.code).toBe(1);
        expect(verbose.stderr).toMatch(/raw: .*127\.0\.0\.1/);
    });

    test("peer ping names the cause of a peer it cannot reach", async () => {
        const beta = peerBox("beta");
        const alpha = peerBox("alpha");
        pin(alpha.box, [{ name: "beta", identity: beta, cert: beta.cert, addrs: [`127.0.0.1:${freePort()}`] }]);
        const result = await alpha.box.toliAsync(["peer", "ping", "beta", "--verbose"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("beta: beta is up, but nothing accepts on toli's port");
        expect(result.stdout).toMatch(/\n {2}raw: 127\.0\.0\.1:\d+: /);
    });
});

const NOW = "2026-12-04T12:00:00.000Z";

/** A heartbeat row a round refreshed a minute before NOW, last seen `seenHoursAgo` hours before it. */
function link(status: PeerLink["status"], seenHoursAgo: number, error: PeerLink["lastError"] = null): PeerLink {
    const at = Date.parse(NOW);
    return {
        status,
        since: new Date(at - 60 * 60_000).toISOString(),
        lastAttemptAt: new Date(at - 60_000).toISOString(),
        lastSeenAt: new Date(at - seenHoursAgo * 3_600_000).toISOString(),
        lastError: error,
        rttMs: status === "up" ? 12 : null,
        misses: status === "up" ? 0 : 5,
    };
}

function writeConnectivity(box: PeerBox, peers: Record<string, PeerLink>): void {
    const dir = join(box.box.root, "state", "fleet");
    mkdirSync(dir, { recursive: true });
    const table: Connectivity = { machine: box.name, updatedAt: NOW, peers };
    writeFileSync(join(dir, "connectivity.json"), JSON.stringify(table));
}

describe("peer list", () => {
    test("says per peer reachable or unreachable and when it was last seen, not only active", () => {
        const alpha = peerBox("alpha");
        const [beta, gamma, delta] = [peerBox("beta"), peerBox("gamma"), peerBox("delta")];
        pin(alpha.box, [
            { name: "beta", identity: beta, addrs: ["10.0.0.2:47123"] },
            { name: "gamma", identity: gamma, addrs: ["10.0.0.3:47123"] },
            { name: "delta", identity: delta, addrs: ["10.0.0.4:47123"] },
        ]);
        const raw = "10.0.0.3:47123: unknown certificate verification error";
        writeConnectivity(alpha, {
            beta: link("up", 0),
            gamma: link("down", 2, { kind: "tls", detail: raw }),
        });
        const rows = alpha.box.ok(["peer", "list"], { now: NOW }).split("\n");
        const row = (name: string): string => rows.find((line) => line.startsWith(`${name}\t`)) ?? "";
        expect(row("beta")).toStartWith("beta\t-\treachable\tlast seen 0 s ago\t");
        expect(row("gamma")).toStartWith("gamma\t-\tunreachable\tlast seen 2 h ago\t");
        expect(row("gamma")).toContain("gamma answered with a certificate or key that is not the one expected");
        expect(row("delta")).toStartWith("delta\t-\tunknown (no heartbeat yet)\tnever seen\t");
        expect(rows.join("\n")).not.toContain(raw);

        const verbose = alpha.box.ok(["peer", "list", "--verbose"], { now: NOW });
        expect(verbose).toContain(`\n\traw: ${raw}`);

        const json = JSON.parse(alpha.box.ok(["peer", "list", "--json"], { now: NOW })) as Array<{
            name: string;
            reach: { state: string; lastSeenAt: string | null; cause: { kind: string } | null } | null;
        }>;
        const gammaJson = json.find((peer) => peer.name === "gamma");
        expect(gammaJson?.reach?.state).toBe("unreachable");
        expect(gammaJson?.reach?.cause?.kind).toBe("certificate");
    });

    test("a row no round refreshed in 10 minutes is unknown, still with its last sighting", () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        pin(alpha.box, [{ name: "beta", identity: beta, addrs: ["10.0.0.2:47123"] }]);
        writeConnectivity(alpha, { beta: { ...link("up", 1), lastAttemptAt: "2026-12-04T11:00:00.000Z" } });
        const out = alpha.box.ok(["peer", "list"], { now: NOW });
        expect(out).toStartWith("beta\t-\tunknown (heartbeat stopped 1 h ago)\tlast seen 1 h ago\t");
    });

    test("an error no cause fits falls back to the heartbeat's words, the raw line only with --verbose", () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        pin(alpha.box, [{ name: "beta", identity: beta, addrs: ["10.0.0.2:47123"] }]);
        const raw = "10.0.0.2:47123: EPIPE something nobody has seen";
        expect(plainCause(raw, "beta")).toBeNull();
        writeConnectivity(alpha, { beta: link("down", 1, { kind: "tls", detail: raw }) });
        const row = alpha.box.ok(["peer", "list"], { now: NOW });
        expect(row).toStartWith("beta\t-\tunreachable\tlast seen 1 h ago\t");
        expect(row).toContain("TLS failed");
        expect(row).not.toContain(raw);
        expect(alpha.box.ok(["peer", "list", "--verbose"], { now: NOW })).toContain(`\n\traw: ${raw}`);
    });
});

/** A backlog task with only what a status report reads. */
function task(id: string, status: Task["status"], title: string): Task {
    const at = "2026-12-04T10:00:00.000Z";
    return { id, project: "toli", title, shape: "ship", status, notes: [], createdAt: at, updatedAt: at };
}

describe("task titles in a status report", () => {
    test("open tasks, most pressing first, bounded, with secrets masked and long titles cut", () => {
        const token = `ghp_${"a1B2".repeat(9)}`;
        const tasks = [
            task("T1", "done", "finished work"),
            task("T2", "queued", `deploy with ${token} please`),
            task("T3", "active", "fix the peer list"),
            task("T4", "held", "x".repeat(200)),
            ...Array.from({ length: 12 }, (_, index) => task(`T${10 + index}`, "queued", `queued ${index}`)),
        ];
        const report = statusTasks(tasks);
        expect(report.open).toBe(15);
        expect(report.list).toHaveLength(STATUS_TASKS_MAX);
        expect(report.list.slice(0, 2).map((entry) => [entry.id, entry.status])).toEqual([
            ["T3", "active"],
            ["T2", "queued"],
        ]);
        expect(report.list[1]?.title).not.toContain(token);
        expect(report.list[1]?.title).toContain("<redacted:");
        expect(JSON.stringify(report)).not.toContain("finished work");
        const held = statusTasks([task("T4", "held", "x".repeat(200))]).list[0];
        expect(held?.title).toHaveLength(STATUS_TITLE_MAX);
    });

    test("a peer on an older toli sends no tasks: counts only, no failure", () => {
        expect(parseStatusTasks(undefined)).toBeUndefined();
        expect(statusTasksText(undefined)).toEqual([
            "tasks: not reported (its toli is older than task titles in status)",
        ]);
    });

    test("peer ask status prints the peer's task titles", async () => {
        const beta = peerBox("beta");
        const status = remoteSnapshot("beta", {
            tasks: {
                open: 12,
                list: [
                    { id: "T7", project: "toli", status: "active", title: "peer diagnostics in words" },
                    { id: "T9", project: "faml", status: "queued", title: "egress test" },
                ],
            },
        });
        const server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            tls: { cert: beta.cert, key: readFileSync(join(beta.box.root, "config", "peer", "tls.key"), "utf8") },
            fetch: () => new Response(status, { headers: { "content-type": "application/json" } }),
        });
        stops.push(() => void server.stop(true));
        const alpha = peerBox("alpha");
        pin(alpha.box, [{ name: "beta", identity: beta, cert: beta.cert, addrs: [`127.0.0.1:${server.port}`] }]);
        const result = await alpha.box.toliAsync(["peer", "ask", "beta", "status"]);
        expect(result.code).toBe(0);
        expect(result.stdout).toContain(
            "tasks (2 of 12 open):\n  T7 active toli: peer diagnostics in words\n  T9 queued faml: egress test",
        );
    });

    test("this machine's status report carries its open task titles", () => {
        const beta = peerBox("beta");
        beta.box.ok(["task", "add", "toli", "make peer list say last seen"]);
        const report = JSON.parse(beta.box.ok(["resources", "--json"])) as {
            tasks?: { open: number; list: Array<{ id: string; title: string }> };
        };
        expect(report.tasks?.open).toBe(1);
        expect(report.tasks?.list[0]?.title).toBe("make peer list say last seen");
    });
});
