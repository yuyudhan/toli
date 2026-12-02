// The daily inbox quota of a paired peer (docs/peers.md "The envelope"): beside the per-message body limit
// (envelope.ts `bodyLimit`), one peer may add at most `peer.inboxBytesPerDay` bytes here per UTC day (default 200 MB),
// counted as the title and body of every message applied from it (talk, delegation, update, link, share, answer,
// introduction). The message that would cross it is refused (429, a reason naming the quota) and the lead gets one
// alert per peer per day. The count lives in state/peer/inbox-quota.json, so it survives a restart, and starts again at
// 00:00 UTC. What this machine writes itself never passes through here.
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadMachine, machineSettings } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, readJson, withLock, writeJsonAtomic } from "../core/util.ts";
import { addInboxItem } from "../records/inbox.ts";
import { peerLog } from "./store.ts";

export const INBOX_BYTES_PER_DAY = 200_000_000;

/** Per peer: the UTC day counted, the bytes applied from it that day, and whether the lead was alerted that day. */
type Usage = Record<string, { day: string; bytes: number; alerted: boolean }>;

/** This machine's daily quota per peer (config/machine.json `peer.inboxBytesPerDay`, a positive integer). */
export function inboxBytesPerDay(): number {
    const set = machineSettings().peer?.inboxBytesPerDay;
    return typeof set === "number" && Number.isInteger(set) && set > 0 ? set : INBOX_BYTES_PER_DAY;
}

/** Change state/peer/inbox-quota.json under its lock; a peer's entry from an earlier day counts as empty. */
function withUsage<T>(peer: string, change: (entry: Usage[string]) => T): T {
    const file = paths.peerInboxQuota();
    mkdirSync(dirname(file), { recursive: true });
    return withLock(paths.lock("peer-inbox-quota"), () => {
        const usage = readJson<Usage>(file, {});
        const day = now().toISOString().slice(0, 10);
        for (const [name, entry] of Object.entries(usage)) if (entry.day !== day) delete usage[name];
        const entry = usage[peer] ?? { day, bytes: 0, alerted: false };
        usage[peer] = entry;
        const result = change(entry);
        writeJsonAtomic(file, usage);
        return result;
    });
}

/**
 * Take `bytes` of `peer`'s quota for one message about to be applied: null when it fits (give it back with
 * `returnInboxQuota` when the message is not applied), else the refusal's reason. The first refusal of a peer on a
 * UTC day posts one alert to this machine's inbox.
 */
export function takeInboxQuota(peer: string, bytes: number): string | null {
    const quota = inboxBytesPerDay();
    const over = withUsage(peer, (entry) => {
        if (entry.bytes + bytes <= quota) {
            entry.bytes += bytes;
            return null;
        }
        const first = !entry.alerted;
        entry.alerted = true;
        return { used: entry.bytes, first };
    });
    if (over === null) return null;
    const reason = `daily inbox quota: ${peer} already added ${over.used} of ${quota} bytes here today (UTC) and this message has ${bytes}; refused until 00:00 UTC (peer.inboxBytesPerDay)`;
    if (over.first) {
        peerLog(reason);
        addInboxItem(
            loadMachine().name,
            `${peer} reached its daily inbox quota here`,
            `${reason}.\n\nIts messages are refused until 00:00 UTC; its sender sees each refusal and keeps the message in its cancelled outbox. This alert comes once a day per peer. Raise \`peer.inboxBytesPerDay\` in config/machine.json if this traffic is expected; \`bin/toli peer remove ${peer}\` if it is not.`,
        );
    }
    return reason;
}

/** Give back what `takeInboxQuota` took for a message that was not applied (still the same UTC day). */
export function returnInboxQuota(peer: string, bytes: number): void {
    withUsage(peer, (entry) => {
        entry.bytes = Math.max(0, entry.bytes - bytes);
    });
}
