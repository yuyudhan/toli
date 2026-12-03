// T942: a worker forwards a job result to the coordinator's inbox within the peer body limit (bodyLimit("inbox")).
import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { bodyLimit } from "../src/peer/envelope.ts";
import { sandbox } from "./helpers.ts";

type Begun = { runId: string };
type Queued = { body: string };

describe("worker job result forwarding", () => {
    test("a result over the inbox body limit is forwarded as its head and the full file's path; a small one as is", () => {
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
        box.ok(["job", "add", "nightly", "--cron", "0 3 * * *", "--prompt", "x"]);
        const outbox = join(box.root, "state", "outbox");
        const results = join(box.root, "data", "jobs", "nightly");
        mkdirSync(outbox, { recursive: true });
        const finish = (body: string, now: string): { path: string; result: string; queued: string } => {
            const begun = JSON.parse(
                box.ok(["job", "begin", "nightly", "--via", "session", "--json"], { now }),
            ) as Begun;
            const before = new Set(readdirSync(outbox));
            box.ok(["job", "finish", "nightly", begun.runId], { stdin: body, now });
            const [file = ""] = readdirSync(outbox).filter((name) => name.endsWith(".json") && !before.has(name));
            const item = JSON.parse(readFileSync(join(outbox, file), "utf8")) as Queued;
            const path = join(results, readdirSync(results).sort().at(-1) ?? "");
            return { path, result: readFileSync(path, "utf8"), queued: item.body };
        };

        const small = finish("report body é", "2026-03-04T03:10:00Z");
        expect(small.queued).toBe(small.result);

        const line = "row ü of a long agent report, repeated past the limit\n";
        const big = finish(line.repeat(Math.ceil((200 * 1024) / Buffer.byteLength(line))), "2026-03-05T03:10:00Z");
        expect(Buffer.byteLength(big.result)).toBeGreaterThan(200 * 1024);
        expect(Buffer.byteLength(big.queued)).toBeLessThanOrEqual(bodyLimit("inbox"));
        const relPath = relative(box.root, big.path);
        expect(relPath).toStartWith("data/jobs/nightly/");
        expect(big.queued).toContain(`on w1: ${relPath}`);
        const head = big.queued.slice(0, big.queued.indexOf("\n\n[cut at"));
        expect(head.length).toBeGreaterThan(60 * 1024);
        expect(big.result.startsWith(head)).toBe(true);
        expect(big.result.endsWith(line)).toBe(true);
    });
});
