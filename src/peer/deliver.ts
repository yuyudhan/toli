// Delivery to paired peers over HTTPS (docs/peers.md "Delivery"): the outbox's items for a peer go out in order, in
// batches of up to 50 signed envelopes, and each receipt settles its item: applied or duplicate removes it (a
// delegation's answer is then recorded, as over ssh), refused moves it to state/outbox/cancelled/ with the reason,
// deferred or failed keeps it and everything after it queued. A peer that comes back announces itself, and what
// waits for it goes out at once. A peer without a listener pulls instead (`/v1/outbox/pending` and `/ack`).
//
// The listener's routes for these live here too: announce, status, pending, ack and rotate (relay routes: relay.ts).
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { bunArgv } from "../core/bun-argv.ts";
import { configuredPullOnly, loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { isJsonObject, now, runAsync, ToliError, warn } from "../core/util.ts";
import type { OutboxItem } from "../jobs/outbox.ts";
import { cancelItems, itemsFor } from "../jobs/outbox-admin.ts";
import type { Queued } from "../jobs/outbox-queue.ts";
import { noteFailedTry, noteReached } from "../jobs/outbox-retries.ts";
import { notePuller } from "../jobs/pull.ts";
import { type Answer, controlEnvelope, postPeer, recordStat, Unreachable } from "./client.ts";
import { type Envelope, type Receipt, sealEnvelope } from "./envelope.ts";
import { loadIdentity } from "./identity.ts";
import { heldFor } from "./relay.ts";
import { flushRelayed } from "./relay-client.ts";
import { BATCH_REQUEST_BYTES, json, type ListenerContext, MAX_BATCH, onBound, readControl, routes } from "./server.ts";
import { activePeer, loadPeers, notePerson, type Peer, peerLog, personField, pushable, updatePeers } from "./store.ts";

/** What one flush did for one peer. */
export type Flush = {
    peer: string;
    sent: number;
    receipts: Receipt[];
    /** Set when no address answered: the items stay queued (and may go over ssh, or wait for a pull). */
    unreachable?: string;
    /** Set when the items got only as far as the peer's relay, which holds them until the peer pulls them there. */
    held?: string;
    error?: string;
};

/** How a delivered item's receipt reaches its sender's own bookkeeping (a delegation's answer). */
export type OnDelivered = (item: OutboxItem, stdout: string, file: string) => void;

/** The envelope an outbox item travels as: its id is the file name, signed fresh on every attempt. */
export function itemEnvelope(peer: Peer, file: string, item: OutboxItem): Envelope {
    const queuedAt = item.queuedAt ?? now().getTime();
    return sealEnvelope(loadIdentity(), {
        id: file.replace(/\.json$/, ""),
        seq: queuedAt,
        from: loadMachine().name,
        to: peer.fingerprint,
        kind: item.kind ?? "inbox",
        title: item.title,
        body: item.body,
        queuedAt,
    });
}

type Claimed = Queued & { claimed: string };

/** What an envelope adds to its outbox item's JSON: ids, fingerprints, nonce and signature. */
const ENVELOPE_OVERHEAD_BYTES = 1024;

/**
 * Claim the peer's queued items, oldest first, up to MAX_BATCH items and BATCH_REQUEST_BYTES (the first is always
 * claimed), a rename, so nothing sends one twice.
 */
function claimFor(peer: Peer): Claimed[] {
    const dir = paths.outboxDir();
    const claimed: Claimed[] = [];
    let bytes = 0;
    for (const queued of itemsFor(peer.name)) {
        if (claimed.length >= MAX_BATCH) break;
        const size = Buffer.byteLength(JSON.stringify(queued.item)) + ENVELOPE_OVERHEAD_BYTES;
        if (claimed.length > 0 && bytes + size > BATCH_REQUEST_BYTES) break;
        const path = join(dir, `${queued.file}.sending-${process.pid}`);
        try {
            renameSync(join(dir, queued.file), path);
        } catch {
            break;
        }
        claimed.push({ ...queued, claimed: path });
        bytes += size;
    }
    return claimed;
}

function release(items: Claimed[]): void {
    for (const { file, claimed } of items) {
        try {
            renameSync(claimed, join(paths.outboxDir(), file));
        } catch (error) {
            warn(`outbox: could not release ${file}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

/**
 * Send what waits for `peer`, batch after batch, until the queue is empty or a batch stops (unreachable, deferred,
 * failed). `onDelivered` sees every applied or duplicate item and what the receiver printed. A peer with a relay
 * (`via`) gets its items through that relay when it has no address or none answers (src/peer/relay.ts). `budgetMs`
 * bounds each batch's request (postPeer): a send someone waits for passes QUICK_MS. The outcome is recorded for `peer
 * list` and `peer status` (src/jobs/outbox-retries.ts): the peer is reached only when it signed receipts (directly or
 * through its relay); no address answering, items left at its relay, or an error is a failed try; a flush that tried
 * nothing (another process is sending its items right now) records nothing (T1407).
 */
export async function flushPeer(peer: Peer, onDelivered?: OnDelivered, budgetMs?: number): Promise<Flush> {
    const flush = await sendQueued(peer, onDelivered, budgetMs);
    const failed = flush.unreachable ?? (flush.receipts.length === 0 ? (flush.held ?? flush.error) : undefined);
    if (failed !== undefined) noteFailedTry(peer.name, failed);
    else if (flush.receipts.length > 0) noteReached(peer.name);
    return flush;
}

async function sendQueued(peer: Peer, onDelivered?: OnDelivered, budgetMs?: number): Promise<Flush> {
    if (!pushable(peer) && peer.via !== undefined) return await flushRelayed(peer, onDelivered);
    const flush: Flush = { peer: peer.name, sent: 0, receipts: [] };
    for (;;) {
        const batch = claimFor(peer);
        if (batch.length === 0) return flush;
        const envelopes = batch.map(({ file, item }) => itemEnvelope(peer, file, item));
        let answer: Awaited<ReturnType<typeof postPeer>>;
        try {
            answer = await postPeer(peer, "/v1/messages", { envelopes }, budgetMs);
        } catch (error) {
            release(batch);
            if (!(error instanceof Unreachable)) throw error;
            // A pin with a relay (an introduced one: its introducer) goes through it rather than waiting.
            if (peer.via !== undefined) {
                const relayed = await flushRelayed(peer, onDelivered);
                return {
                    ...relayed,
                    ...(relayed.held === undefined ? {} : { held: `${error.message}; ${relayed.held}` }),
                    sent: flush.sent + relayed.sent,
                    receipts: [...flush.receipts, ...relayed.receipts],
                };
            }
            flush.unreachable = error.message;
            return flush;
        }
        const receipts = Array.isArray(answer.value.receipts) ? (answer.value.receipts as Receipt[]) : [];
        const byId = new Map(receipts.map((receipt) => [receipt.id, receipt]));
        const refused: string[] = [];
        let stopped = receipts.length === 0;
        const each = Math.round(answer.ms / batch.length);
        for (const [index, queued] of batch.entries()) {
            const receipt = byId.get(envelopes[index]?.id ?? "");
            if (stopped || receipt === undefined || receipt.status === "deferred" || receipt.status === "failed") {
                stopped = true;
                release([queued]);
                if (receipt !== undefined) flush.receipts.push(receipt);
                continue;
            }
            flush.receipts.push(receipt);
            recordStat({
                peer: peer.name,
                id: receipt.id,
                kind: queued.item.kind ?? "inbox",
                transport: "https",
                ms: each,
                outcome: receipt.status,
            });
            if (receipt.status === "refused") {
                renameSync(queued.claimed, join(paths.outboxDir(), queued.file));
                refused.push(queued.file);
                continue;
            }
            rmSync(queued.claimed, { force: true });
            flush.sent += 1;
            try {
                onDelivered?.(queued.item, receipt.stdout, queued.file);
            } catch (error) {
                flush.error = `${queued.file}: delivered, then ${error instanceof Error ? error.message : String(error)}`;
            }
        }
        if (refused.length > 0) {
            const reasons = [...new Set(flush.receipts.filter((r) => r.status === "refused").map((r) => r.reason))];
            cancelItems(refused, `${peer.name} refused: ${reasons.join("; ")}`);
        }
        if (answer.status !== 200 && receipts.length === 0) {
            flush.error = `${peer.name} answered ${answer.status}: ${String(answer.value.error ?? "")}`;
            return flush;
        }
        if (stopped) return flush;
    }
}

/** Every active peer with something queued for it, flushed one after another (directly, or through its relay). */
export async function flushAll(onDelivered?: OnDelivered): Promise<Flush[]> {
    const flushes: Flush[] = [];
    for (const peer of loadPeers().filter(
        (entry) => entry.status === "active" && (pushable(entry) || entry.via !== undefined),
    ))
        if (itemsFor(peer.name).length > 0) flushes.push(await flushPeer(peer, onDelivered));
    return flushes;
}

/** The outbox hook, loaded lazily: it reaches src/fleet/delegate.ts, which imports the outbox, which may load this module. */
export async function delegationHook(): Promise<OnDelivered> {
    const { onOutboxDelivered } = await import("../jobs/outbox-delivered.ts");
    return (item, stdout) => onOutboxDelivered({ item, stdout });
}

// Announce: this machine is (back) on these addresses, and whose it is (its user's first name, docs/peers.md); the
// peer sends what waits for it here. A machine configured to take no inbound connection (`--inbound off`) says so, the
// same as in its pulls, so its peers keep it pull-only.

async function announceAll(context: ListenerContext, addrs: string[]): Promise<void> {
    const person = personField();
    const inbound = configuredPullOnly() ? { inbound: false } : {};
    for (const peer of loadPeers().filter(pushable)) {
        try {
            const answer = await postPeer(
                peer,
                "/v1/announce",
                controlEnvelope(peer, "announce", { addrs, version: context.version, ...inbound, ...person }),
            );
            if (answer.status !== 200)
                peerLog(`announce to ${peer.name}: ${answer.status} ${String(answer.value.error ?? "")}`);
        } catch (error) {
            peerLog(`announce to ${peer.name}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}

onBound.push((context, addrs) => {
    if (addrs.length > 0) void announceAll(context, addrs);
});

export function parsed(envelope: Envelope): Record<string, unknown> {
    try {
        const value: unknown = JSON.parse(envelope.body);
        return isJsonObject(value) ? value : {};
    } catch {
        return {};
    }
}

/**
 * Record what `peer` said of itself in a pull or an announce: `inbound: false` (it takes no inbound connection, so
 * nothing is pushed to it) or not. Writes config/peers.json only when that changes.
 */
function noteInbound(peer: Peer, pullOnly: boolean): void {
    if ((peer.inbound === false) === pullOnly) return;
    updatePeers((peers) => {
        const entry = peers.find((candidate) => candidate.name === peer.name);
        if (entry === undefined) return;
        if (pullOnly) entry.inbound = false;
        else delete entry.inbound;
    });
}

routes.set("POST /v1/announce", async (request, context) => {
    const control = await readControl(request, context, "announce");
    if (control instanceof Response) return control;
    const body = parsed(control.envelope);
    const addrs = Array.isArray(body.addrs) ? body.addrs.filter((addr) => typeof addr === "string").slice(0, 8) : [];
    const version = typeof body.version === "string" ? body.version : undefined;
    if (addrs.length > 0 || (version !== undefined && version !== control.peer.version))
        updatePeers((peers) => {
            const peer = peers.find((entry) => entry.name === control.peer.name);
            if (peer === undefined) return;
            peer.addrs = [...new Set([...(addrs as string[]), ...peer.addrs])].slice(0, 8);
            // Which toli it runs: an introducer sends an introduction only to one that reads it (src/peer/introducer.ts).
            if (version !== undefined) peer.version = version;
        });
    notePerson(control.peer.name, body.person);
    // A machine that announces has a listener: it is pull-only only if it says so (a stale flag from a pull made
    // while its listener was off is cleared here).
    noteInbound(control.peer, body.inbound === false);
    const peer = activePeer(control.peer.name);
    peerLog(`${control.peer.name} announced ${addrs.join(", ") || "no address"}`);
    // Deliver what waits for it, without holding up its request.
    if (peer !== undefined && itemsFor(peer.name).length > 0)
        void delegationHook()
            .then((hook) => flushPeer(peer, hook))
            .then((flush) =>
                peerLog(
                    `after ${peer.name}'s announce: sent ${flush.sent}${flush.unreachable ? `, unreachable: ${flush.unreachable}` : ""}`,
                ),
            )
            .catch((error) =>
                peerLog(`after ${peer.name}'s announce: ${error instanceof Error ? error.message : String(error)}`),
            );
    return json({ ok: true, waiting: peer === undefined ? 0 : itemsFor(peer.name).length });
});

// Status: what `bin/toli resources --json` reports here, for a peer allowed `status`.

routes.set("POST /v1/status", async (request, context) => {
    const control = await readControl(request, context, "status");
    if (control instanceof Response) return control;
    const result = await runAsync(bunArgv([paths.codeBin(), "resources", "--json"]), {
        cwd: paths.root(),
        env: { TOLI_ROOT: paths.root() },
        timeoutMs: 60_000,
    });
    if (result.code !== 0) return json({ error: `resources exited ${result.code}` }, 500);
    return new Response(result.stdout, { headers: { "content-type": "application/json" } });
});

/**
 * `bin/toli peer ask <peer> status`: that machine's `resources --json`, over HTTPS, within `budgetMs` if given. Every
 * failure is a ToliError of one line: the peer is offline, timed out, refused, or gave a bad answer (T3012).
 */
export async function askStatus(
    peer: Peer,
    budgetMs?: number,
): Promise<{ value: Record<string, unknown>; ms: number }> {
    let answer: Answer;
    try {
        answer = await postPeer(peer, "/v1/status", controlEnvelope(peer, "status", {}), budgetMs);
    } catch (error) {
        if (!(error instanceof Unreachable)) throw error;
        throw new ToliError(`${peer.name} ${error.timedOut ? "timed out" : "is offline"}: ${error.message}`);
    }
    recordStat({
        peer: peer.name,
        id: "status",
        kind: "status",
        transport: "https",
        ms: answer.ms,
        outcome: String(answer.status),
    });
    if (answer.status !== 200) {
        const reason = answer.value.error;
        if (typeof reason !== "string" || reason === "")
            throw new ToliError(`${peer.name} gave a bad answer: HTTP ${answer.status}`);
        throw new ToliError(`${peer.name} answered ${answer.status}: ${reason}`);
    }
    if (typeof answer.value.available !== "boolean")
        throw new ToliError(`${peer.name} gave a bad answer: not a status report`);
    return { value: answer.value, ms: answer.ms };
}

// Pull: a peer without a listener asks for what waits for it here, applies it, then acknowledges the receipts.

routes.set("POST /v1/outbox/pending", async (request, context) => {
    const control = await readControl(request, context, "pending");
    if (control instanceof Response) return control;
    const peer = control.peer;
    notePuller(peer.name);
    const body = parsed(control.envelope);
    notePerson(peer.name, body.person);
    noteInbound(peer, body.inbound === false);
    const envelopes = itemsFor(peer.name)
        .slice(0, MAX_BATCH)
        .map(({ file, item }) => itemEnvelope(peer, file, item));
    // What this machine holds for it as a relay, sealed by other peers (src/peer/relay.ts).
    return json({ envelopes, relayed: heldFor(peer.fingerprint) });
});

routes.set("POST /v1/outbox/ack", async (request, context) => {
    const control = await readControl(request, context, "ack");
    if (control instanceof Response) return control;
    const body = parsed(control.envelope);
    const receipts = Array.isArray(body.receipts) ? (body.receipts as Receipt[]) : [];
    const hook = await delegationHook();
    const queued = new Map(itemsFor(control.peer.name).map((entry) => [entry.file.replace(/\.json$/, ""), entry]));
    // Each refused item keeps the peer's own reason; an older peer's receipt may carry none.
    const refused = new Map<string, string>();
    let acked = 0;
    for (const receipt of receipts) {
        const entry = isJsonObject(receipt) ? queued.get(String(receipt.id)) : undefined;
        if (entry === undefined) continue;
        if (receipt.status === "refused") {
            const reason = typeof receipt.reason === "string" ? receipt.reason.replace(/\s+/g, " ").trim() : "";
            refused.set(entry.file, `${control.peer.name} refused it: ${reason || "no reason given"}`);
            continue;
        }
        if (receipt.status !== "applied" && receipt.status !== "duplicate") continue;
        const path = join(paths.outboxDir(), entry.file);
        const claimed = `${path}.acking-${process.pid}`;
        try {
            renameSync(path, claimed);
        } catch {
            continue;
        }
        rmSync(claimed, { force: true });
        acked += 1;
        recordStat({
            peer: control.peer.name,
            id: String(receipt.id),
            kind: entry.item.kind ?? "inbox",
            transport: "https",
            ms: 0,
            outcome: `pulled ${receipt.status}`,
        });
        try {
            hook(entry.item, String(receipt.stdout ?? ""), entry.file);
        } catch (error) {
            warn(`outbox: ${entry.file} pulled, then ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    if (refused.size > 0) cancelItems([...refused.keys()], `${control.peer.name} refused them`, refused);
    return json({ acked, cancelled: refused.size });
});
