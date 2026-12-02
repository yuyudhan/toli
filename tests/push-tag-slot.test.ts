// `bin/toli push <p> --tag <name>` of a tag whose commits origin's branches already hold sends no new commit, so a
// pre-push hook that runs no heavy step on such a push (`# toli-tag-push-light-without-new-commits`, the project's word
// about its hook) needs no heavy-build slot: a release tag on a merged commit waited ~40 minutes behind another
// project's build only to have its hook skip (T594). A tag that does send new commits still waits for its slot.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdSlot, LOADED_MS, runs, slotBox, until } from "./build-slot-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

// Each test runs a real git push to a local bare origin beside a real slot holder.
setDefaultTimeout(2 * LOADED_MS);

/** No slot of its own, as a jawan's push could see. */
const UNCAPPED = { CARGO_BUILD_JOBS: "99", TOLI_BUILD_SLOT: "" };
const DECLARATION = "# toli-tag-push-light-without-new-commits";

const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);

/**
 * One busy-able build slot, project "app" (its origin a bare repository in the sandbox) and a pre-push hook that
 * records the slot it runs in and runs its heavy check (a cargo build) only when a pushed ref sends a commit no origin
 * branch has; `declared` adds the declaration line.
 */
function tagProject(declared: boolean): { box: Sandbox; dir: string; log: string; marks: string } {
    const { box, log } = slotBox(1, 3);
    const dir = withProject(box, "app");
    box.ok(["project", "set", "app", "--standing-push", "yes"]);
    const marks = join(box.root, ".hook-marks");
    writeFileSync(
        join(dir, ".git", "hooks", "pre-push"),
        [
            "#!/bin/sh",
            ...(declared ? [DECLARATION] : []),
            `echo "slot=\${TOLI_BUILD_SLOT:-none}" >> ${marks}`,
            "while read -r local_ref local_sha remote_ref remote_sha; do",
            '    if [ -n "$(git rev-list "$local_sha" --not --remotes=origin)" ]; then',
            "        STUB_LABEL=p exec cargo test",
            "    fi",
            "done",
            "exit 0",
            "",
        ].join("\n"),
        { mode: 0o755 },
    );
    return { box, dir, log, marks };
}

describe("push --tag and the heavy-build slot", () => {
    test("a tag on a commit origin already holds, through a declaring hook, ends beside the busy slot holding none", async () => {
        const { box, dir, log, marks } = tagProject(true);
        box.git(dir, ["tag", "-a", "v1.0.0", "-m", "v1.0.0"]);
        const object = box.git(dir, ["rev-parse", "refs/tags/v1.0.0"]);
        const holder = await holdSlot(box, log);
        let ended = false;
        const push = box.toliAsync(["push", "app", "--tag", "v1.0.0"], { env: UNCAPPED }).finally(() => {
            ended = true;
        });
        try {
            await until("the tag push ending while the slot is still busy", () => ended);
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        const result = await push;
        expect(result.code).toBe(0);
        expect(result.stderr).toContain("sends no commit origin's branches lack");
        expect(result.stderr).not.toContain("waiting for a heavy-build slot");
        expect(lines(marks)).toEqual(["slot=none"]);
        expect(runs(log).map((run) => run.label)).toEqual(["a"]);
        expect(box.git(dir, ["ls-remote", "origin", "refs/tags/v1.0.0"])).toContain(object);
        expect((await holder.done).code).toBe(0);
    });

    test("a tag on a commit origin lacks still waits for the slot and runs its hook in it", async () => {
        const { box, dir, log, marks } = tagProject(true);
        box.git(dir, ["commit", "--allow-empty", "-m", "release v1.0.1"]);
        box.git(dir, ["tag", "-a", "v1.0.1", "-m", "v1.0.1"]);
        const holder = await holdSlot(box, log);
        const push = box.toliAsync(["push", "app", "--tag", "v1.0.1"], { env: UNCAPPED });
        const queue = join(box.root, "state", "build-slots", "queue");
        try {
            await until(
                "the tag push waiting in line for the busy slot",
                () => existsSync(queue) && readdirSync(queue).some((name) => name.endsWith(".wait")),
            );
            expect(lines(marks)).toEqual([]);
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        expect((await holder.done).code).toBe(0);
        const result = await push;
        expect(result.code).toBe(0);
        expect(result.stderr).toContain("waiting for a heavy-build slot (1 busy)");
        expect(lines(marks)).toEqual(["slot=1"]);
        expect(runs(log).find((run) => run.label === "p")).toMatchObject({ slot: "1", args: "test" });
    });

    test("a tag on a commit origin holds, through a hook that does not declare it light, keeps the slot and says why", () => {
        const { box, dir, marks } = tagProject(false);
        box.git(dir, ["tag", "-a", "v1.0.2", "-m", "v1.0.2"]);
        const result = box.toli(["push", "app", "--tag", "v1.0.2"], { env: UNCAPPED });
        expect(result.code).toBe(0);
        expect(result.stderr).toContain(`declares no \`${DECLARATION}\``);
        expect(lines(marks)).toEqual(["slot=1"]);
    });
});
