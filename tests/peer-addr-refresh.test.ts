// The tick's address refresh (docs/peers.md "Addresses that go stale"): a paired peer none of whose addresses answers
// is looked for where the machine's mesh VPN and its fleet entry say it is now. An address where it answers with its
// pinned key and certificate goes first in config/peers.json and the user is told once; a machine there calling
// itself by that name with another key changes nothing and is raised as someone passing for it; a peer that answers
// where it was is left alone.
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PeerBox, peerBox, pin } from "./peer-fixture.ts";
import { type Listening, serve } from "./peer-serve-fixture.ts";

const running: Listening[] = [];
afterEach(async () => {
    for (const listening of running.splice(0)) await listening.stop();
});

async function start(box: PeerBox): Promise<Listening> {
    const listening = await serve(box);
    running.push(listening);
    return listening;
}

/** `netbird status --json` in `box` lists one peer at `ip`. */
function netbirdLists(box: PeerBox, ip: string): void {
    box.box.stub("netbird", `echo '{"peers":{"details":[{"fqdn":"moved.nb","netbirdIp":"${ip}"}]}}'`);
}

function addrsOf(box: PeerBox, name: string): string[] {
    const file = JSON.parse(readFileSync(join(box.box.root, "config", "peers.json"), "utf8")) as {
        peers: Array<{ name: string; addrs: string[]; key: string }>;
    };
    return file.peers.find((peer) => peer.name === name)?.addrs ?? [];
}

function inbox(box: PeerBox): Array<{ title: string; body: string }> {
    const dir = join(box.box.root, "data", "inbox");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
        .sort()
        .map((file) => {
            const body = readFileSync(join(dir, file), "utf8");
            return { title: body.split("\n")[0]?.replace(/^# /, "") ?? "", body };
        });
}

/** Eleven minutes after now: past the refresh interval, so the next tick looks again. */
const later = () => new Date(Date.now() + 11 * 60 * 1000).toISOString();

describe("the tick refreshes a lost peer's address", () => {
    test("a peer found at a new address with its pinned key moves there, and the user is told once", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const listening = await start(beta);
        // Beta was paired at 127.0.0.2, where nothing listens now; NetBird says it is at 127.0.0.1.
        const old = `127.0.0.2:${listening.port}`;
        const moved = `127.0.0.1:${listening.port}`;
        pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, certSig: beta.certSig, addrs: [old] }]);
        netbirdLists(alpha, "127.0.0.1");
        alpha.box.ok(["job", "tick"]);
        expect(addrsOf(alpha, "beta")).toEqual([moved, old]);
        const notices = inbox(alpha).filter((item) => item.title === "address for beta changed");
        expect(notices).toHaveLength(1);
        expect(notices[0]?.body).toContain(`address for beta changed: it answers at ${moved}`);
        expect(notices[0]?.body).toContain(beta.fingerprint);
        expect(readFileSync(join(alpha.box.root, "logs", "peer.log"), "utf8")).toContain(
            `address for beta changed: it answers at ${moved}`,
        );
        // It answers where it is now: the next refresh changes nothing and says nothing.
        alpha.box.ok(["job", "tick"], { now: later() });
        expect(addrsOf(alpha, "beta")).toEqual([moved, old]);
        expect(inbox(alpha).filter((item) => item.title === "address for beta changed")).toHaveLength(1);
    }, 120_000);

    test("its fleet entry's ssh host, resolved again, is where it is looked for too", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const listening = await start(beta);
        const old = `127.0.0.2:${listening.port}`;
        const moved = `127.0.0.1:${listening.port}`;
        pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, certSig: beta.certSig, addrs: [old] }]);
        writeFileSync(
            join(alpha.box.root, "config", "fleet.json"),
            JSON.stringify({ machines: [{ name: "beta", ssh: "beta-box", root: "/srv/toli" }] }),
        );
        alpha.box.stub(
            "ssh",
            'if [ "$1" = "-G" ] && [ "$2" = "beta-box" ]; then echo "user dev"; echo "hostname 127.0.0.1"; exit 0; fi; exit 255',
        );
        alpha.box.ok(["job", "tick"]);
        expect(addrsOf(alpha, "beta")).toEqual([moved, old]);
        expect(inbox(alpha).filter((item) => item.title === "address for beta changed")).toHaveLength(1);
    }, 120_000);

    test("a machine calling itself the peer with another key changes nothing and is raised once", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const impostor = peerBox("beta");
        const listening = await start(impostor);
        const old = `127.0.0.2:${listening.port}`;
        pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, certSig: beta.certSig, addrs: [old] }]);
        netbirdLists(alpha, "127.0.0.1");
        alpha.box.ok(["job", "tick"]);
        alpha.box.ok(["job", "tick"], { now: later() });
        expect(addrsOf(alpha, "beta")).toEqual([old]);
        const titles = inbox(alpha).map((item) => item.title);
        expect(titles.filter((title) => title === "someone may be passing for beta")).toHaveLength(1);
        expect(titles).not.toContain("address for beta changed");
        const raised = inbox(alpha).find((item) => item.title === "someone may be passing for beta");
        expect(raised?.body).toContain(impostor.fingerprint);
        expect(raised?.body).toContain(beta.fingerprint);
    }, 120_000);

    test("a peer that answers where it is pinned is left alone", async () => {
        const alpha = peerBox("alpha");
        const beta = peerBox("beta");
        const listening = await start(beta);
        const live = `127.0.0.1:${listening.port}`;
        pin(alpha.box, [{ name: beta.name, identity: beta, cert: beta.cert, certSig: beta.certSig, addrs: [live] }]);
        netbirdLists(alpha, "127.0.0.1");
        alpha.box.ok(["job", "tick"]);
        expect(addrsOf(alpha, "beta")).toEqual([live]);
        expect(inbox(alpha).map((item) => item.title)).not.toContain("address for beta changed");
    }, 120_000);
});
