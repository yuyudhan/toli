import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox } from "./helpers.ts";

type Begun = { runId: string; prompt: string };

describe("job prompt owner holds", () => {
    // T5158: a scheduled run ordered a release tag on a project whose owner had said "prepare only".
    test("the prompt carries the release-hold rule and each project's notes Holds section", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["job", "add", "hourly", "--cron", "0 * * * *", "--prompt", "check things"], {
            now: "2026-03-04T10:00:30",
        });
        const dir = join(box.root, "data", "projects", "acme");
        mkdirSync(dir, { recursive: true });
        writeFileSync(
            join(dir, "notes.md"),
            "# acme\n\n## Holds\n\n- 2026-12-04 Owner: prepare 1.2 only; no tag until Owner approves.\n\n## Delivery\n\nMode pr.\n",
        );
        const other = join(box.root, "data", "projects", "quiet");
        mkdirSync(other, { recursive: true });
        writeFileSync(join(other, "notes.md"), "# quiet\n\n## Holds\n\n## Delivery\n\nMode pr.\n");
        const begun = JSON.parse(
            box.ok(["job", "begin", "hourly", "--via", "session", "--json"], { now: "2026-03-04T11:00:05" }),
        ) as Begun;
        expect(begun.prompt).toContain(
            "- Never order or perform merge, tag, pin, promote or push on a project with an active hold in its notes; list it instead.",
        );
        expect(begun.prompt).toContain(
            "Holds (data/projects/acme/notes.md):\n- 2026-12-04 Owner: prepare 1.2 only; no tag until Owner approves.",
        );
        expect(begun.prompt).not.toContain("Mode pr.");
        expect(begun.prompt).not.toContain("data/projects/quiet/notes.md");
    });
});
