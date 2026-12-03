// The outbox's choice of transport (docs/peers.md "Delivery"), for its synchronous callers: a target that is a paired
// peer with an address gets HTTPS, through `bin/toli peer flush` as a subprocess (the outbox runs synchronously,
// fetch does not); ssh is the fallback when HTTPS fails and `peer.sshFallback` is on; otherwise the items wait.
import { bunArgv } from "../core/bun-argv.ts";
import { paths } from "../core/paths.ts";
import { run, writeJsonAtomic } from "../core/util.ts";
import type { OutboxItem, SendResult } from "../jobs/outbox.ts";
import type { Flush } from "./deliver.ts";
import { activePeer, type Peer, peerSettings, pushable } from "./store.ts";

const FLUSH_TIMEOUT_MS = 10 * 60_000;

/** The active paired peer named `name` that this machine connects to (an address, inbound taken), if any. */
export function httpPeer(name: string | undefined): Peer | undefined {
    if (name === undefined) return undefined;
    const peer = activePeer(name);
    return peer !== undefined && pushable(peer) ? peer : undefined;
}

/** The active paired peer named `name` this machine cannot connect to, reached through a relay (`via`), if any. */
export function relayedPeer(name: string | undefined): Peer | undefined {
    if (name === undefined) return undefined;
    const peer = activePeer(name);
    return peer !== undefined && !pushable(peer) && peer.via !== undefined ? peer : undefined;
}

/**
 * The active paired peer named `name` that accepts no inbound connection and has no relay: what is queued for it
 * waits here until it pulls (`/v1/outbox/pending`), never pushed by a send; only the minute tick tries it over HTTPS
 * (src/jobs/pull-peer-retry.ts).
 */
export function pullingPeer(name: string | undefined): Peer | undefined {
    if (name === undefined) return undefined;
    const peer = activePeer(name);
    return peer !== undefined && peer.inbound === false && peer.via === undefined ? peer : undefined;
}

/** Whether a peer HTTPS could not reach may still get its messages over ssh. */
export function sshFallback(): boolean {
    return peerSettings().sshFallback;
}

/**
 * Flush `target` (a peer's name, or every peer) over HTTPS in a subprocess and return what it did. `own` names an item
 * whose sender records its answer itself (`sendNow`'s caller), so the delegation hook skips it; `quick` bounds each
 * request to QUICK_MS (`peer flush --quick`), for a send someone waits for.
 */
export function flushSync(target: string | null, own?: string, quick = false): Flush[] {
    const argv = bunArgv([paths.codeBin(), "peer", "flush", ...(target === null ? ["--all"] : [target])]);
    if (own !== undefined) argv.push("--own", own);
    if (quick) argv.push("--quick");
    const result = run([...argv, "--json"], {
        cwd: paths.root(),
        env: { TOLI_ROOT: paths.root() },
        timeoutMs: FLUSH_TIMEOUT_MS,
    });
    if (result.code !== 0) {
        const why = (result.stderr || result.stdout).trim() || `exited ${result.code}`;
        return [{ peer: target ?? "peers", sent: 0, receipts: [], error: `peer flush: ${why}` }];
    }
    try {
        return JSON.parse(result.stdout) as Flush[];
    } catch {
        return [{ peer: target ?? "peers", sent: 0, receipts: [], error: "peer flush printed no JSON" }];
    }
}

/**
 * What a flush says of item `id` to its sender: delivered, refused (kept in state/outbox/cancelled/), or held at the
 * peer's relay for it to pull (`relayed`); null when it says none of these (no receipt, nothing at its relay).
 */
function receiptResult(peer: Peer, flushed: Flush | undefined, id: string): SendResult | null {
    const receipt = flushed?.receipts.find((entry) => entry.id === id);
    if (receipt?.status === "applied" || receipt?.status === "duplicate")
        return { delivered: true, stdout: receipt.stdout };
    if (receipt?.status === "refused")
        return {
            delivered: false,
            pulled: false,
            refused: receipt.reason ?? "no reason",
            error: `${peer.name} refused it: ${receipt.reason ?? "no reason"} (kept in state/outbox/cancelled/)`,
        };
    if (receipt === undefined && flushed?.held !== undefined)
        return { delivered: false, pulled: true, relayed: peer.via ?? "", error: flushed.held };
    return null;
}

/**
 * Send one item to a peer this machine connects to, now and within QUICK_MS (`peer flush --quick`): queue it and flush
 * it. Its SendResult, or (a string) why none of the peer's addresses answered, for the caller to try ssh or leave it
 * queued for the tick.
 */
export function sendPushed(peer: Peer, item: OutboxItem, queued: string, id: string): SendResult | string {
    writeJsonAtomic(queued, item);
    const flushed = flushSync(peer.name, id, true)[0];
    const settled = receiptResult(peer, flushed, id);
    if (settled !== null) return settled;
    const receipt = flushed?.receipts.find((entry) => entry.id === id);
    if (receipt !== undefined || flushed?.unreachable === undefined)
        return {
            delivered: false,
            pulled: false,
            error: `${peer.name} ${receipt?.status ?? "did not take it"}: ${receipt?.reason ?? flushed?.error ?? "no receipt"}`,
        };
    return flushed.unreachable;
}

/**
 * Send one item to a peer reached only through its relay (src/peer/relay.ts): queue it and hand it to the relay now.
 * It is delivered when the relay already had it and its recipient's receipt came back; otherwise its recipient pulls
 * it there, and the minute tick settles it by that receipt (`pulled`, `relayed`).
 */
export function sendRelayed(peer: Peer, item: OutboxItem, queued: string, id: string): SendResult {
    writeJsonAtomic(queued, item);
    const relay = peer.via ?? "";
    const flushed = flushSync(peer.name, id)[0];
    return (
        receiptResult(peer, flushed, id) ?? {
            delivered: false,
            pulled: true,
            relayed: relay,
            error: flushed?.unreachable ?? flushed?.error ?? `held at ${relay} for ${peer.name} to pull`,
        }
    );
}
