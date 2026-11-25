// A `bin/toli build-slot --hold <pid>` for a process already inside a heavy-build slot queued behind that
// very slot (its subject's own ancestor holds it), so on a one-slot machine it waited forever, and `--hold`, `--cargo`
// or `--runner` given a command after `--` exited 0 without ever running it. A holder for a process inside a slot now
// holds nothing and returns at once; those flags with a command are refused.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Started, slotBox, start, toliArgs, until } from "./build-slot-fixture.ts";
import { TOLI_BIN } from "./helpers.ts";

/** The variables naming an enclosing slot, dropped by a layer that rebuilds its environment. */
const UNSET_MARKER = "env -u TOLI_BUILD_SLOT -u TOLI_BUILD_SLOT_HOLDER";

describe("a holder for a process inside a heavy-build slot", () => {
    test("returns at once without a ticket, from inside the slot or from outside it", async () => {
        const { box } = slotBox(1, 3);
        const slots = join(box.root, "state", "build-slots");
        const rc = join(box.root, ".rc");
        const subject = join(box.root, ".subject");
        const stop = join(box.root, ".stop");
        // The slot's command runs a holder for its own shell (bounded, so a regression fails instead of hanging), then
        // records its pid and stays in the slot until the test lets it go.
        const inner = [
            `timeout 10 ${UNSET_MARKER} "$0" build-slot --hold $$ --cwd . ; echo "$?" > ${rc}`,
            `echo $$ > ${subject}`,
            `until [ -e ${stop} ]; do kill -0 ${process.pid} 2>/dev/null || exit 1; sleep 0.2; done`,
        ].join("; ");
        const started: Started[] = [];
        try {
            const outer = start(box, toliArgs("build-slot", "--", "sh", "-c", inner, TOLI_BIN));
            started.push(outer);
            await until("the holder inside the slot", () => existsSync(subject), 20_000);
            expect(readFileSync(rc, "utf8").trim()).toBe("0");
            // A holder started outside the slot (no marker, its own ancestry outside) for a process inside it, killed
            // after 10 s so a regression fails instead of hanging (macOS has no `timeout` on the fixture's PATH).
            const pid = readFileSync(subject, "utf8").trim();
            const outside = start(box, toliArgs("build-slot", "--hold", pid, "--cwd", box.root));
            started.push(outside);
            const bound = setTimeout(() => outside.proc.kill("SIGKILL"), 10_000);
            const done = await outside.done;
            clearTimeout(bound);
            expect(done.code).toBe(0);
            expect(done.stderr).not.toContain("waiting for a heavy-build slot");
            expect(readdirSync(join(slots, "queue")).filter((name) => name.endsWith(".wait"))).toEqual([]);
            expect(readdirSync(slots).filter((name) => /^cargo-\d+\.held$/.test(name))).toEqual([]);
            writeFileSync(stop, "");
            expect((await outer.done).code).toBe(0);
        } finally {
            for (const proc of started) proc.proc.kill("SIGKILL");
        }
    }, 60_000);
});

describe("build-slot's holder flags take no command", () => {
    // A pid no process has, so a regression that ignores the command returns at once instead of holding a slot.
    test.each(["--hold", "--cargo", "--runner"])(
        "%s <pid> -- <command> is refused, the command never run",
        async (flag) => {
            const { box } = slotBox(1, 3);
            const ran = join(box.root, ".ran");
            const done = await start(box, toliArgs("build-slot", flag, "999999999", "--", "touch", ran)).done;
            expect(done.code).not.toBe(0);
            expect(done.stderr).toContain(`${flag} <pid> takes no command`);
            expect(existsSync(ran)).toBe(false);
        },
        30_000,
    );
});
