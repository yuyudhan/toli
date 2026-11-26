// T3233: a worker's untargeted items (job results, alerts) go to its coordinator. When that coordinator is a paired
// peer, they go over the peer's HTTPS link like a `talk` does, not over ssh to the `coordinator.ssh` name (a
// coordinator that takes no inbound ssh never got them). `doctor` names such items once they wait over an hour.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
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

/**
 * `alpha`, a worker whose machine.json names its coordinator by ssh `beta` (its fleet name, not an ssh host), whose
 * fleet list has beta under another ssh name and taking no inbound ssh, and which is paired with beta at `betaAddr`.
 * Every ssh call alpha makes fails and is logged.
 */
function worker(beta: PeerBox, betaAddr: string): { alpha: PeerBox; sshLog: string } {
    const alpha = peerBox("alpha");
    alpha.box.ok([
        "init",
        "--name",
        "alpha",
        "--role",
        "worker",
        "--coordinator-ssh",
        "beta",
        "--coordinator-root",
        "/srv/toli",
    ]);
    writeFileSync(
        join(alpha.box.root, "config", "fleet.json"),
        JSON.stringify({ machines: [{ name: "beta", ssh: "beta.vpn", root: "/srv/toli", inbound: false }] }),
    );
    pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, addrs: [betaAddr] }]);
    pin(beta.box, [{ name: alpha.name, identity: alpha, cert: alpha.cert, addrs: [] }]);
    const sshLog = join(alpha.box.root, "ssh-log");
    alpha.box.stub("ssh", `echo "SSH $*" >> "${sshLog}"; echo "ssh: no route" >&2; exit 255`);
    return { alpha, sshLog };
}

/** Run job `nightly` once on `box` and finish it with `body`: a worker queues the result for its coordinator. */
function finishJob(box: PeerBox, body: string): void {
    box.box.ok(["job", "add", "nightly", "--cron", "0 3 * * *", "--prompt", "x"]);
    const begun = JSON.parse(box.box.ok(["job", "begin", "nightly", "--via", "session", "--json"])) as {
        runId: string;
    };
    box.box.ok(["job", "finish", "nightly", begun.runId], { stdin: body });
}

function inboxTitles(box: PeerBox): string[] {
    const dir = join(box.box.root, "data", "inbox");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf8").split("\n")[0] ?? "");
}

function queuedFiles(box: PeerBox): string[] {
    const dir = join(box.box.root, "state", "outbox");
    return existsSync(dir) ? readdirSync(dir).filter((file) => file.endsWith(".json")) : [];
}

type Check = { level: string; name: string; detail: string };

function outboxCheck(box: PeerBox): Check | undefined {
    const checks = JSON.parse(box.box.toli(["doctor", "--json"]).stdout) as Check[];
    return checks.find((check) => check.name === "outbox");
}

describe("a worker's results for a coordinator that is a paired peer (T3233)", () => {
    test("go over the peer's HTTPS link, never over ssh", async () => {
        const beta = peerBox("beta");
        const listening = await serve(beta);
        running.push(listening);
        const { alpha, sshLog } = worker(beta, `127.0.0.1:${listening.port}`);
        finishJob(alpha, "nightly report body");
        expect(queuedFiles(alpha)).toEqual([]);
        expect(inboxTitles(beta).some((title) => title.includes("job nightly"))).toBe(true);
        expect(existsSync(sshLog) ? readFileSync(sshLog, "utf8") : "").toBe("");
    }, 60_000);

    test("wait for that peer while it is offline, named in outbox list, the digest and doctor", () => {
        const beta = peerBox("beta");
        const { alpha, sshLog } = worker(beta, `127.0.0.1:${freePort()}`);
        finishJob(alpha, "nightly report body");
        const [file = ""] = queuedFiles(alpha);
        expect(file).not.toBe("");
        expect(existsSync(sshLog) ? readFileSync(sshLog, "utf8") : "").toBe("");
        const rows = JSON.parse(alpha.box.ok(["outbox", "list", "--json"])) as Array<{ to: string }>;
        expect(rows.map((row) => row.to)).toEqual(["beta"]);
        expect(outboxCheck(alpha)?.level).toBe("ok");

        // Two hours later it still waits: doctor warns, naming the peer and its HTTPS link, not an ssh check.
        const path = join(alpha.box.root, "state", "outbox", file);
        const item = JSON.parse(readFileSync(path, "utf8")) as { queuedAt: number };
        const twoHoursAgo = Date.now() - 2 * 60 * 60_000;
        writeFileSync(path, JSON.stringify({ ...item, queuedAt: twoHoursAgo }));
        utimesSync(path, twoHoursAgo / 1000, twoHoursAgo / 1000);
        const late = outboxCheck(alpha);
        expect(late?.level).toBe("warn");
        expect(late?.detail).toContain("1 message for beta over HTTPS");
        expect(late?.detail).toContain("bin/toli peer flush beta");
        expect(late?.detail).not.toContain("ssh beta");
        expect(alpha.box.ok(["digest"])).toContain("waiting to send: 1 to beta, oldest 2 h");
        expect(existsSync(sshLog) ? readFileSync(sshLog, "utf8") : "").toBe("");
    }, 60_000);
});
