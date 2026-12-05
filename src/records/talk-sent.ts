// The `talk` messages this machine sent (state/talk-sent.jsonl, the newest TALK_KEEP), with their kind
// (src/records/talk-kind.ts): the inbox tick skips a peer's question this machine answered with a quoting `talk`
// (src/records/word-holds.ts), and `delegation update` never holds for the user a raised or reported hold that only
// restates a Sardar message sent from here (src/records/delegated-word.ts).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { paths } from "../core/paths.ts";
import { now, withLock, writeTextAtomic } from "../core/util.ts";
import type { TalkKind } from "./talk-kind.ts";
import { collapse } from "./word-question.ts";

/** At most this many sent `talk` lines are kept. */
const TALK_KEEP = 500;
/** A reply quotes a message when it holds this much of its question (or all of a shorter one). */
const QUOTE_CHARS = 60;

/** A sent `talk`; `kind` is missing on a line written before talk-sent recorded it. */
export type SentTalk = { to: string; at: string; words: string; kind?: TalkKind };

/**
 * Record a `talk` this machine sent to `to`, of `kind`. The append and the trim run under one lock, the trim by temp
 * file and rename, so concurrent sends never tear or lose a line (T5197).
 */
export function noteTalkSent(to: string, words: string, kind: TalkKind): void {
    const file = paths.talkSent();
    mkdirSync(dirname(file), { recursive: true });
    withLock(paths.lock("talk-sent"), () => {
        appendFileSync(file, `${JSON.stringify({ to, at: now().toISOString(), words, kind })}\n`);
        const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
        if (lines.length > TALK_KEEP) writeTextAtomic(file, `${lines.slice(-TALK_KEEP).join("\n")}\n`);
    });
}

/** Every recorded `talk`, oldest first; a line that does not parse (a torn write) is skipped. */
export function sentTalks(): SentTalk[] {
    if (!existsSync(paths.talkSent())) return [];
    return readFileSync(paths.talkSent(), "utf8")
        .split("\n")
        .filter(Boolean)
        .flatMap((line) => {
            try {
                return [JSON.parse(line) as SentTalk];
            } catch {
                return [];
            }
        });
}

/** Whether a `talk` to `from` sent after `receivedAt` quotes `question`. */
export function answeredByTalk(from: string, receivedAt: string, question: string, talks: SentTalk[]): boolean {
    const quote = collapse(question).toLowerCase().slice(0, QUOTE_CHARS);
    return talks.some(
        (talk) => talk.to === from && talk.at > receivedAt && collapse(talk.words).toLowerCase().includes(quote),
    );
}

/**
 * Whether `question`, held on `owner` (a hold it raised or reported here), only restates a Sardar message this machine
 * sent it with `talk`: an order or ask for that machine's lead, which a toli without talk kinds holds for its user,
 * its question the message's words as sent (with talk's `- kind:` footer line run on), and raises back here. It does
 * when the question starts with the talk's first QUOTE_CHARS characters, or is a shorter talk's words whole; a
 * question that only quotes the talk inside its own words asks something of its own. A `--for-user` talk restated is
 * a real question and never matches.
 */
export function restatesOwnTalk(owner: string, question: string): boolean {
    const asked = collapse(question).toLowerCase();
    return sentTalks().some((talk) => {
        if (talk.to !== owner || talk.kind !== "sardar") return false;
        const words = collapse(talk.words).toLowerCase();
        if (words.length >= QUOTE_CHARS) return asked.startsWith(words.slice(0, QUOTE_CHARS));
        return words !== "" && (asked === words || asked.startsWith(`${words} - kind:`));
    });
}
