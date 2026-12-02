import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import { loadMachine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, out, printJson, readStdin, requireName, stamp, ToliError, warn, writeTextAtomic } from "../core/util.ts";
import { redactText } from "../jawans/redact-config.ts";
import { deliverRunReply } from "../jawans/replies.ts";
import { ackedThrough, acknowledge, isStamp, markShown } from "./acks.ts";
import { holdPeerMessage } from "./word-holds.ts";

export type InboxItem = { file: string; path: string; stamp: string; from: string; title: string; unseen: boolean };

const STAMP_LENGTH = stamp(new Date(0)).length;

/** The sender a file written into data/inbox/ by hand (not `<stamp>-<from>.md`, as `inbox add` names it) shows. */
const UNKNOWN_SENDER = "unknown";

/**
 * The stamp and sender of inbox file `file`. A file that was not named `<stamp>-<from>.md` (written into data/inbox/
 * by hand rather than by `inbox add`) takes its modification time as its stamp, so it orders, wakes and acknowledges
 * like any other item instead of sorting after every stamp and staying unread forever.
 */
function itemIdentity(dir: string, file: string): { stamp: string; from: string } {
    const named = file.slice(0, STAMP_LENGTH);
    if (isStamp(named) && file.charAt(STAMP_LENGTH) === "-")
        return { stamp: named, from: file.slice(STAMP_LENGTH + 1, -".md".length) };
    return { stamp: stamp(new Date(statSync(join(dir, file)).mtimeMs)), from: UNKNOWN_SENDER };
}

/**
 * The inbox items, oldest first; with `after`, only those stamped above it. A file at or below `after` is never opened:
 * the inbox keeps every message ever received, and the wake (a minute tick) must not read them all (T4619).
 */
export function listInbox(after = ""): InboxItem[] {
    const dir = paths.inboxDir();
    if (!existsSync(dir)) return [];
    const acked = ackedThrough("inbox");
    return readdirSync(dir)
        .filter((file) => file.endsWith(".md"))
        .map((file) => ({ file, ...itemIdentity(dir, file) }))
        .filter((item) => item.stamp > after)
        .map(({ file, stamp: itemStamp, from }) => {
            const path = join(dir, file);
            return {
                file,
                path,
                stamp: itemStamp,
                from,
                title: (readFileSync(path, "utf8").split("\n", 1)[0] ?? "").replace(/^#\s*/, ""),
                unseen: itemStamp > acked,
            };
        })
        .sort((a, b) => a.stamp.localeCompare(b.stamp) || a.file.localeCompare(b.file));
}

/**
 * The `- via:` label of a message another machine sent over ssh (pushed by it, or pulled from it): ssh checked a login
 * or a host key, never the peer key pinned for that name, so the label says so instead of naming that key.
 */
export function sshVia(from: string): string {
    return `ssh ${from} (unverified: no peer key checked)`;
}

/** The `- via:` line of a message from another machine: a verified peer's, or one delivered over ssh (`sshVia`). */
export const OTHER_MACHINE_VIA =
    /^- via: (peer \S+ \(fingerprint [0-9a-f]+\)|ssh \S+ \(unverified: no peer key checked\))$/m;

/**
 * Store one inbox message; used locally and by deliveries from other machines. `via` names how a message from
 * another machine arrived (`peer <name> (fingerprint ...)` for a verified peer, `sshVia` over ssh): the wake fences
 * such words.
 */
export function addInboxItem(from: string, title: string, body: string, via?: string): string {
    const at = now();
    let path = join(paths.inboxDir(), `${stamp(at)}-${from}.md`);
    // Same-millisecond deliveries get the next free millisecond so neither overwrites the other.
    for (let bump = 1; existsSync(path); bump++) {
        path = join(paths.inboxDir(), `${stamp(new Date(at.getTime() + bump))}-${from}.md`);
    }
    const header = [
        `- from: ${from}`,
        ...(via === undefined ? [] : [`- via: ${via}`]),
        `- received: ${at.toISOString()}`,
    ];
    writeTextAtomic(path, redactText(`# ${title}\n\n${header.join("\n")}\n\n${body.trimEnd()}\n`));
    return path;
}

function add(argv: string[]): void {
    const args = new Args(argv, { values: ["from", "title", "via"] });
    args.maxPositional(0);
    const from = requireName("machine", args.str("from"));
    const title = args.str("title");
    if (!title) throw new ToliError("inbox add needs --title");
    const via = args.str("via");
    if (via !== undefined && !/^[\w .:()/-]{1,120}$/.test(via))
        throw new ToliError("inbox add: --via is one short line");
    const body = redactText(readStdin());
    if (body.trim() === "") throw new ToliError("inbox add needs the message body on stdin");
    // A reply to a jawan run's talk goes to that run while it lives (src/jawans/replies.ts), else to the lead here.
    const toRun = deliverRunReply(from, title, body);
    if (toRun !== null && "delivered" in toRun) {
        out(toRun.delivered);
        return;
    }
    const path = addInboxItem(from, title, toRun?.inboxBody ?? body, via);
    out(path);
    // A question for the user's word goes into the Needs-you queue too; a failure there never refuses the message.
    try {
        if (from === loadMachine().name) return;
        const held = holdPeerMessage(from, body, path);
        if (held !== null) out(held);
    } catch (error) {
        warn(`not held for the user's word: ${error instanceof Error ? error.message : String(error)}`);
    }
}

function list(argv: string[]): void {
    const args = new Args(argv, { booleans: ["json", "unseen"] });
    args.maxPositional(0);
    const items = listInbox().filter((item) => !args.bool("unseen") || item.unseen);
    markShown(
        "inbox",
        items.map((item) => item.stamp),
    );
    if (args.bool("json")) {
        printJson(items);
        return;
    }
    if (items.length === 0) {
        out(args.bool("unseen") ? "inbox: nothing unseen" : "inbox: empty");
        return;
    }
    for (const item of items)
        out(`${item.unseen ? "*" : " "} ${item.stamp}\t${item.from}\t${item.title}\t${item.path}`);
}

function ack(argv: string[]): void {
    acknowledge(
        "inbox",
        argv,
        listInbox().map((item) => item.stamp),
        "inbox item",
    );
}

export function inboxCommand(argv: string[]): void {
    const [sub, ...rest] = argv;
    switch (sub) {
        case "add":
            add(rest);
            break;
        case "list":
            list(rest);
            break;
        case "ack":
            ack(rest);
            break;
        default:
            throw new ToliError("usage: toli inbox add|list|ack");
    }
}
