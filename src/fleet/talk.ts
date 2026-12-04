// `bin/toli talk <machine|person> [--run <id>] [--for-user] ["<words>"]` and `talk --all "<words>"` (every active paired
// peer, each once): talk to a machine's lead (docs/sardars.md).
// With words, they go to that machine's inbox, which wakes its lead; this is also how leads message each other. Without,
// this terminal opens that machine's lead conversation (`bin/toli lead attach`, over `ssh -t` for another machine). A
// person is named by their first name, alone or with this installation's title ("Sam", "Sam <user>"), as their machine
// shared it (docs/peers.md). A jawan run's talk names its run, and `--run <id>` sends the reply to that run on the
// target machine instead of its lead (src/jawans/replies.ts, docs/sardars.md "Replies to a jawan's talk").
// A message is for the receiving lead (`- kind: sardar`: a status ask, a chase, an order) unless `--for-user` marks it
// as a question for that machine's user (`- kind: user-question`), the only kind toli holds there for his word.
// Words that are a jawan brief (`TOLI_BRIEF` first) still go, with a warning to send work by
// `bin/toli delegate <machine> "<title>" --brief <file>` instead. To a paired peer a message may be as long as its
// envelope takes (src/peer/envelope.ts `bodyLimit("inbox")`, 64 KiB): a longer one is refused before it is queued, and
// one over 16 KiB (what a peer on toli v0.7.5 or before takes) goes with a warning. To any other machine (ssh) a
// message over 4 KB still goes with the same warning.
import { Args } from "../core/args.ts";
import { fleetMachine, inboundOff, inboundOffText, loadFleet, loadMachine, remoteToliCommand } from "../core/config.ts";
import { persona } from "../core/persona.ts";
import { isValidName, out, stamp, ToliError, warn } from "../core/util.ts";
import { redactText } from "../jawans/redact-config.ts";
import { deliverRunReply, forRunLine, ownRun, runIdArg, runTalkLines } from "../jawans/replies.ts";
import { queuedText, sendToMachine } from "../jobs/outbox.ts";
import { bodyLimit } from "../peer/envelope.ts";
import { activePeer, expired, loadPeers } from "../peer/store.ts";
import { addInboxItem } from "../records/inbox.ts";
import { kindLine, type TalkKind } from "../records/talk-kind.ts";
import { noteTalkSent } from "../records/talk-sent.ts";
import { asksForWord, isBriefText } from "../records/word-holds.ts";
import { attachLead } from "./lead.ts";

/**
 * The machine `word` names: a machine (this one, the fleet's, an active paired peer) by its own name first, else the
 * one whose user has that first name, alone or followed by this installation's title. A name two machines share is
 * refused, naming both; a peer's person is only matched here, never acted on.
 */
export function talkTarget(word: string, self: string): string {
    const peers = loadPeers().filter((peer) => peer.status === "active");
    if (word === self || loadFleet().machines.some((m) => m.name === word) || peers.some((p) => p.name === word))
        return word;
    const names = persona();
    const spoken = word.trim().replace(/\s+/g, " ").toLowerCase();
    const people = [
        { machine: self, person: names.userFirstName },
        ...peers.map((peer) => ({ machine: peer.name, person: peer.person ?? "" })),
    ];
    const matches = people
        .filter(
            ({ person }) =>
                person !== "" && [person, `${person} ${names.user}`].some((n) => n.toLowerCase() === spoken),
        )
        .map(({ machine }) => machine);
    if (matches.length > 1)
        throw new ToliError(
            `talk: "${word}" is the person at ${matches.length} machines (${matches.join(", ")}): name the machine instead`,
        );
    if (matches[0] !== undefined) return matches[0];
    if (!isValidName(word))
        throw new ToliError(
            `talk: "${word}" is no machine here and no paired peer's person (bin/toli peer list shows each peer's person)`,
        );
    return word;
}

/** What an ssh delivery (no envelope check) takes before `talk` warns that a message that long is work to hand over. */
const SSH_TALK_WARN_BYTES = 4096;

/** The most a peer on toli v0.7.5 or before takes in one message: past it, the warning says it comes back cancelled. */
const OLDER_PEER_TALK_BYTES = 16 * 1024;

/** How to send work instead of a message to `machine`. */
function delegateHint(machine: string): string {
    return `send work with \`bin/toli delegate ${machine} "<title>" --brief <file>\` (it arrives as a task its lead runs, and its questions come back held)`;
}

/** Why `words` should go by `bin/toli delegate ... --brief` instead of `talk` to `machine`, or null when they need not. */
function talkBriefWarning(machine: string, words: string, paired: boolean): string | null {
    const bytes = Buffer.byteLength(words, "utf8");
    const kb = Math.ceil(bytes / 1024);
    const why = isBriefText(words)
        ? "starts with TOLI_BRIEF: a brief is work to run, not a message"
        : paired
          ? bytes > OLDER_PEER_TALK_BYTES
              ? `is ${kb} KB, over ${OLDER_PEER_TALK_BYTES / 1024} KB: a peer on toli v0.7.5 or before refuses it, and it comes back cancelled`
              : null
          : bytes > SSH_TALK_WARN_BYTES
            ? `is ${kb} KB, over ${SSH_TALK_WARN_BYTES / 1024} KB: a message that long is work to hand over`
            : null;
    return why === null ? null : `talk: this message ${why}; ${delegateHint(machine)}`;
}

/** Refuse a message to the paired peer `machine` whose `body` is over what the peer's envelope check takes. */
function checkPeerSize(machine: string, body: string): void {
    const bytes = Buffer.byteLength(body, "utf8");
    const limit = bodyLimit("inbox");
    if (bytes > limit)
        throw new ToliError(
            `talk: this message is ${Math.ceil(bytes / 1024)} KB, over ${limit / 1024} KB, the most a peer takes in one message: shorten or split it, or ${delegateHint(machine)}`,
        );
}

/**
 * The message a lead gets for `words` from `from`, with what it is for (`kind`) and how to answer, and `lines` after
 * (a run's tags).
 */
export function talkMessage(
    from: string,
    words: string,
    lines: string[] = [],
    kind: TalkKind = "sardar",
): { title: string; body: string } {
    return {
        title: `message from ${from}`,
        body: [
            redactText(words.trim()),
            "",
            `- from: ${from} (its lead, or the user there)`,
            kindLine(kind, from),
            `- reply: \`bin/toli talk ${from} "<reply>"\`; work to hand over: \`bin/toli delegate ${from} ...\``,
            ...lines,
        ].join("\n"),
    };
}

/**
 * Send `title`/`body` (a message of `kind`) to another machine's lead now (or queue it), recording the talk; returns
 * the one result line.
 */
function sendTalk(
    self: string,
    machineName: string,
    words: string,
    kind: TalkKind,
    title: string,
    body: string,
): string {
    const sent = sendToMachine(self, fleetMachine(machineName), title, body, `talk-${self}-${stamp()}-${machineName}`);
    noteTalkSent(machineName, words, kind);
    if (sent.delivered) return `sent to ${machineName}'s lead; its reply arrives here as a wake`;
    if (!sent.pulled) warn(sent.error);
    return queuedText(machineName, sent);
}

/**
 * Send `words` to `machineName`'s lead as a Sardar message, as `bin/toli talk <machine> "<words>"` does, and record the
 * talk; returns the one result line (sent, or queued).
 */
export function talkTo(self: string, machineName: string, words: string): string {
    const { title, body } = talkMessage(self, words);
    if (activePeer(machineName) !== undefined) checkPeerSize(machineName, body);
    return sendTalk(self, machineName, words, "sardar", title, body);
}

/**
 * `talk --all "<words>"`: one message to every active paired peer's lead, each once (a peer listed twice, or this
 * machine, is not sent twice or to itself; a revoked peer gets none), with one `<peer>: <result>` line each. A peer
 * whose introduced pin expired is named as not sent. A send that fails is named on its line and the rest still go,
 * none is retried; the exit is 1 when any was not sent.
 */
function talkAll(args: Args, self: string): number {
    if (args.positional.length > 1 || args.bool("for-user"))
        throw new ToliError('talk --all takes only the words: bin/toli talk --all "<words>"');
    if (args.str("run") !== undefined)
        throw new ToliError("talk --all goes to every peer's lead; --run names one machine's run");
    const words = args.positional[0];
    if (words === undefined) throw new ToliError('talk --all needs the words: bin/toli talk --all "<words>"');
    if (words.trim() === "") throw new ToliError("talk: the message is empty");
    const peers = new Map<string, boolean>();
    for (const peer of loadPeers())
        if (peer.status === "active" && peer.name !== self && !peers.has(peer.name))
            peers.set(peer.name, !expired(peer));
    if (peers.size === 0) throw new ToliError("talk --all: no active paired peer (bin/toli peer list)");
    const run = ownRun();
    const { title, body } = talkMessage(self, words, run === null ? [] : runTalkLines(self, run));
    checkPeerSize("<machine>", body);
    const warning = talkBriefWarning("<machine>", words, true);
    if (warning !== null) warn(warning);
    let failed = 0;
    for (const [peer, valid] of [...peers].sort(([a], [b]) => a.localeCompare(b))) {
        try {
            if (!valid)
                throw new ToliError("its introduced pin expired; its introducer renews it (bin/toli peer list)");
            out(`${peer}: ${sendTalk(self, peer, words, "sardar", title, body)}`);
        } catch (error) {
            failed += 1;
            out(`${peer}: not sent: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
    out(
        `${peers.size - failed} of ${peers.size} paired peers sent or queued${failed === 0 ? "" : `; ${failed} not sent (named above)`}`,
    );
    return failed === 0 ? 0 : 1;
}

export async function talkCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, { values: ["run"], booleans: ["for-user", "all"] });
    const self = loadMachine().name;
    if (args.bool("all")) return talkAll(args, self);
    args.maxPositional(2);
    const machineName = talkTarget(args.pos(0, "machine"), self);
    const words = args.positional[1];
    const forRun = args.str("run");
    if (forRun !== undefined && words === undefined) throw new ToliError("talk --run needs the reply's words");
    const forUser = args.bool("for-user");
    if (forUser && words === undefined) throw new ToliError("talk --for-user needs the question's words");
    if (words !== undefined) {
        if (words.trim() === "") throw new ToliError("talk: the message is empty");
        const run = ownRun();
        const kind: TalkKind = forUser ? "user-question" : "sardar";
        const { title, body } = talkMessage(
            self,
            words,
            [
                ...(run === null ? [] : runTalkLines(self, run)),
                ...(forRun === undefined ? [] : [forRunLine(runIdArg(forRun))]),
            ],
            kind,
        );
        const paired = machineName !== self && activePeer(machineName) !== undefined;
        if (paired) checkPeerSize(machineName, body);
        const warning = talkBriefWarning(machineName, words, paired);
        if (warning !== null) warn(warning);
        if (!forUser && asksForWord(words, true))
            warn(
                `talk: sent as a Sardar message: ${machineName}'s lead answers it or does it, and it is never held for its user; a question only that machine's user can answer goes with \`bin/toli talk ${machineName} --for-user "<question>"\``,
            );
        const replies =
            run === null
                ? []
                : [`a reply sent with --run ${run.id} comes to this run: bin/toli run replies --wait <minutes>`];
        if (machineName === self) {
            const toRun = deliverRunReply(self, title, body);
            if (toRun !== null && "delivered" in toRun) out(toRun.delivered);
            else out(`posted to this machine's inbox: ${addInboxItem(self, title, toRun?.inboxBody ?? body)}`);
            for (const line of replies) out(line);
            return 0;
        }
        out(sendTalk(self, machineName, words, kind, title, body));
        for (const line of replies) out(line);
        return 0;
    }
    if (machineName === self) return attachLead();
    const target = fleetMachine(machineName);
    if (inboundOff(target))
        throw new ToliError(
            `${inboundOffText(target)}: talk to its lead there, or with \`bin/toli talk ${machineName} "<words>"\``,
        );
    const proc = Bun.spawn(["ssh", "-t", target.ssh, remoteToliCommand(target.root, "lead attach")], {
        env: process.env,
        stdio: ["inherit", "inherit", "inherit"],
    });
    return await proc.exited;
}
