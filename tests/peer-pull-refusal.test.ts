// A pull's refusals keep the puller's reason (docs/peers.md "Delivery"): two real installations, the sender's
// listener on 127.0.0.1 and a receiver that only pulls. Each refused item moves to cancelled/ with
// `<peer> refused it: <reason>`, and the one inbox note lists that reason under the item; an older toli's ack that
// gives no reason is kept as `no reason given` (T831). A worker's untargeted result the coordinator refuses is still
// listed as waiting for that coordinator by fleet name (T3233).
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { controlEnvelope, postPeer } from "../src/peer/client.ts";
import { loadPeers } from "../src/peer/store.ts";
import { type PeerBox, peerBox, pin } from "./peer-fixture.ts";
import { type Listening, serve } from "./peer-serve-fixture.ts";

const running: Listening[] = [];
afterEach(async () => {
    for (const listening of running.splice(0)) await listening.stop();
});

/** alpha listens; beta reaches it, pulls, and grants alpha only `share`, so beta refuses alpha's talk. */
async function pair(): Promise<{ alpha: PeerBox; beta: PeerBox }> {
    const alpha = peerBox("alpha");
    const beta = peerBox("beta");
    const listening = await serve(alpha, {});
    running.push(listening);
    pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, addrs: [] }]);
    pin(beta.box, [
        {
            name: alpha.name,
            identity: alpha,
            cert: alpha.cert,
            addrs: [`127.0.0.1:${listening.port}`],
            allow: ["share"],
        },
    ]);
    return { alpha, beta };
}

function reasons(box: PeerBox): string[] {
    const cancelled = JSON.parse(box.box.ok(["outbox", "list", "--cancelled", "--json"])) as Array<{ reason: string }>;
    return cancelled.map((item) => item.reason);
}

/** The bodies of `box`'s inbox notes about items beta refused in a pull, oldest first. */
function notices(box: PeerBox): string[] {
    const dir = join(box.box.root, "data", "inbox");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .sort()
        .map((file) => readFileSync(join(dir, file), "utf8"))
        .filter((text) => text.split("\n")[0] === "# 1 outbox item not sent: beta refused them");
}

/** beta pulls from alpha the way an older toli does, acknowledging every item refused with no reason. */
async function pullRefusingWithoutReason(beta: PeerBox): Promise<void> {
    const saved = process.env.TOLI_ROOT;
    process.env.TOLI_ROOT = beta.box.root;
    try {
        const peer = loadPeers().find((entry) => entry.name === "alpha");
        if (peer === undefined) throw new Error("beta has no pin of alpha");
        const pending = await postPeer(peer, "/v1/outbox/pending", controlEnvelope(peer, "pending", {}));
        const envelopes = pending.value.envelopes as Array<{ id: string }>;
        expect(envelopes).toHaveLength(1);
        const receipts = envelopes.map(({ id }) => ({ id, status: "refused", stdout: "" }));
        const ack = await postPeer(peer, "/v1/outbox/ack", controlEnvelope(peer, "ack", { receipts }));
        expect(ack.value).toEqual({ acked: 0, cancelled: 1 });
    } finally {
        if (saved === undefined) delete process.env.TOLI_ROOT;
        else process.env.TOLI_ROOT = saved;
    }
}

describe("a refusal in a pull's acknowledgement (T831)", () => {
    test("keeps the puller's reason on the cancelled item and lists it in the note", async () => {
        const { alpha, beta } = await pair();
        alpha.box.ok(["talk", "beta", "may I?"]);
        expect(beta.box.ok(["peer", "pull"])).toBe("alpha: 0 applied");
        expect(JSON.parse(alpha.box.ok(["outbox", "list", "--json"]))).toEqual([]);
        const reason = "beta refused it: alpha lacks the talk permission here";
        expect(reasons(alpha)).toEqual([reason]);
        const notes = notices(alpha);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain(`\n  ${reason}\n`);
    });

    test("an older toli's ack without a reason is kept as 'no reason given'", async () => {
        const { alpha, beta } = await pair();
        alpha.box.ok(["talk", "beta", "and now?"]);
        await pullRefusingWithoutReason(beta);
        expect(reasons(alpha)).toEqual(["beta refused it: no reason given"]);
        const notes = notices(alpha);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("\n  beta refused it: no reason given\n");
    });

    test("a worker's result its coordinator refuses is listed as waiting for that coordinator, with the reason", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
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
        alpha.box.stub("ssh", `echo "ssh: no route" >&2; exit 255`);
        const listening = await serve(alpha, {});
        running.push(listening);
        pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, addrs: [] }]);
        pin(beta.box, [
            { name: alpha.name, identity: alpha, cert: alpha.cert, addrs: [`127.0.0.1:${listening.port}`] },
        ]);
        alpha.box.ok(["job", "add", "nightly", "--cron", "0 3 * * *", "--prompt", "x"]);
        const begun = JSON.parse(alpha.box.ok(["job", "begin", "nightly", "--via", "session", "--json"])) as {
            runId: string;
        };
        alpha.box.ok(["job", "finish", "nightly", begun.runId], { stdin: "nightly report body" });
        await pullRefusingWithoutReason(beta);
        expect(reasons(alpha)).toEqual(["beta refused it: no reason given"]);
        const notes = notices(alpha);
        expect(notes).toHaveLength(1);
        expect(notes[0]).toMatch(/\n- [^\n]+ to beta: [^\n]*\n {2}beta refused it: no reason given\n/);
    }, 60_000);
});
