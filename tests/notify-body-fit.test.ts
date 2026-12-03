// T4948: an alert a worker forwards through notify() fits the peer inbox body limit (bodyLimit("inbox")).
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { loadMachine } from "../src/core/config.ts";
import { notify } from "../src/jobs/outbox.ts";
import { bodyLimit } from "../src/peer/envelope.ts";
import { inProcess, sandbox } from "./helpers.ts";

type Queued = { body: string };

describe("notify on a worker", () => {
    test("an alert body over the inbox limit is queued as its head and the inbox item's path; a small one as is", () => {
        const box = sandbox();
        box.ok([
            "init",
            "--name",
            "w1",
            "--role",
            "worker",
            "--coordinator-ssh",
            "coord",
            "--coordinator-root",
            "/srv/toli",
        ]);
        box.stub("ssh", "echo unreachable >&2; exit 255");
        const outbox = join(box.root, "state", "outbox");
        mkdirSync(outbox, { recursive: true });
        const send = (body: string, id: string): { inbox: string; queued: string } => {
            let inbox = "";
            inProcess(
                box.root,
                () => {
                    inbox = notify(loadMachine(), "alert", body, id);
                },
                { PATH: `${box.stubs}:${process.env.PATH ?? ""}` },
            );
            const queued = JSON.parse(readFileSync(join(outbox, `${id}.json`), "utf8")) as Queued;
            return { inbox, queued: queued.body };
        };

        expect(send("small alert é", "alert-small").queued).toBe("small alert é");

        const line = "alert ü line repeated past the limit\n";
        const body = line.repeat(Math.ceil((200 * 1024) / Buffer.byteLength(line)));
        const big = send(body, "alert-big");
        expect(Buffer.byteLength(big.queued)).toBeLessThanOrEqual(bodyLimit("inbox"));
        expect(big.queued).toContain(`on w1: ${relative(box.root, big.inbox)}`);
        const head = big.queued.slice(0, big.queued.indexOf("\n\n[cut at"));
        expect(head.length).toBeGreaterThan(60 * 1024);
        expect(body.startsWith(head)).toBe(true);
        expect(readdirSync(outbox)).toContain("alert-big.json");
    });
});
