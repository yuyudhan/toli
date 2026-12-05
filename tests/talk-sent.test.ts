// state/talk-sent.jsonl (src/records/talk-sent.ts) under concurrent `bin/toli talk` sends (T5197): an append and the
// trim to the newest TALK_KEEP lines ran without a lock, so a send racing another's trim tore or lost a line. Each
// send now appends and trims under one lock, the trim by temp file and rename; a torn line already there is skipped.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type SentTalk, sentTalks } from "../src/records/talk-sent.ts";
import { inProcess, tempDir } from "./helpers.ts";

const TALK_SENT = join(import.meta.dir, "..", "src", "records", "talk-sent.ts");
/** talk-sent.ts's TALK_KEEP. */
const KEEP = 500;
const SENDERS = 8;
const SENDS = 100;
/** Long words widen each write, so an unlocked trim overlaps another sender's append. */
const PAD = "x".repeat(2000);

/** A bun process under TOLI_ROOT `root` that records SENDS talks to `sender`, words `<sender>:<n>:<pad>`. */
function sender(root: string, name: string): Promise<number> {
    const script = [
        `import { noteTalkSent } from ${JSON.stringify(TALK_SENT)};`,
        `for (let n = 0; n < ${SENDS}; n++) noteTalkSent(${JSON.stringify(name)}, \`${name}:\${n}:${PAD}\`, "plain");`,
    ].join("\n");
    const child = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
        env: { PATH: process.env.PATH ?? "", TOLI_ROOT: root },
        stdout: "ignore",
        stderr: "inherit",
    });
    return child.exited;
}

describe("talk-sent.jsonl", () => {
    test("concurrent sends past the trim limit tear no line and keep the newest of each sender", async () => {
        const root = tempDir("talk-sent");
        const names = Array.from({ length: SENDERS }, (_, index) => `peer${index}`);
        expect(await Promise.all(names.map((name) => sender(root, name)))).toEqual(names.map(() => 0));
        const lines = readFileSync(join(root, "state", "talk-sent.jsonl"), "utf8")
            .split("\n")
            .filter(Boolean);
        const parsed = lines.map((line) => JSON.parse(line) as { to: string; words: string });
        expect(parsed).toHaveLength(KEEP);
        // Each sender's kept talks are its newest ones, in order: none lost between them.
        for (const name of names) {
            const kept = parsed.filter((talk) => talk.to === name).map((talk) => Number(talk.words.split(":")[1]));
            expect(kept).toEqual(Array.from({ length: kept.length }, (_, index) => SENDS - kept.length + index));
        }
    }, 60_000);

    test("a torn line is skipped when read, never fatal", () => {
        const root = tempDir("talk-sent");
        mkdirSync(join(root, "state"));
        const whole = JSON.stringify({ to: "peer", at: "2026-12-04T11:59:46.228Z", words: "hello", kind: "plain" });
        writeFileSync(join(root, "state", "talk-sent.jsonl"), `${whole}\n{"to":"peer","at":"2026-12-04T11:5\n`);
        let talks: SentTalk[] = [];
        inProcess(root, () => {
            talks = sentTalks();
        });
        expect(talks.map((talk) => talk.words)).toEqual(["hello"]);
    });
});
