// A build inside a heavy-build slot asks for a slot again (the cargo shim's `build-slot`, the rustc wrapper's
// `build-slot --cargo` on its cargo's `rustc -vV` probe) and must run in the slot it is in. T3257: on a one-slot Linux
// worker with a full disk, the slot's holder could not write its record into its lock file, so the nested request saw no
// busy slot naming its marker or an ancestor, queued behind the very slot its parent held, and waited forever at 0% CPU.
// A slot whose flock is held while its record is missing now counts as the enclosing one for a process whose marker
// names it and whose ancestors include the holder the marker names.
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { slotBox, start, toliArgs } from "./build-slot-fixture.ts";
import { TOLI_BIN } from "./helpers.ts";

/** toli's rustc wrapper, cargo's RUSTC_WRAPPER for a cargo that bypasses the shim. */
const RUSTC_WRAPPER = resolve(import.meta.dir, "..", "bin", "shims", "toli-rustc-wrapper");

/** How long a nested request may take before the test calls it stuck and kills the slot's command. */
const STUCK_MS = 20_000;

describe("a nested slot request whose slot lost its holder record (T3257)", () => {
    test.each([
        ["bin/toli build-slot -- <command>", (ran: string) => `"$0" build-slot -- touch ${ran}`],
        ["the rustc wrapper's probe (build-slot --cargo)", (_ran: string, cargo: string) => `${cargo} test`],
    ])(
        "%s runs in the enclosing slot at once",
        async (_label, nested) => {
            const { box } = slotBox(1, 3);
            const lockFile = join(box.root, "state", "build-slots", "1.lock");
            const ran = join(box.root, ".ran");
            // A cargo that bypasses the shim: its `rustc -vV` probe goes through toli's rustc wrapper.
            const bin = join(box.root, ".cargo", "bin");
            mkdirSync(bin, { recursive: true });
            const rustc = join(bin, "rustc");
            writeFileSync(rustc, '#!/bin/sh\necho "rustc 1.90.0 (fake)"\n');
            const cargo = join(bin, "cargo");
            writeFileSync(cargo, `#!/bin/sh\n"$RUSTC_WRAPPER" ${rustc} -vV >/dev/null || exit 1\ntouch ${ran}\n`);
            chmodSync(rustc, 0o755);
            chmodSync(cargo, 0o755);
            // The slot's command empties its lock file (the record a full disk never let its holder write), then asks
            // for a slot from inside it.
            const inner = `: > ${lockFile}; ${nested(ran, cargo)}`;
            const outer = start(box, toliArgs("build-slot", "--", "sh", "-c", inner, TOLI_BIN), {
                RUSTC_WRAPPER,
                TOLI_RUSTC_WRAPPER_NEXT: "",
            });
            // Killed once stuck, so a regression fails instead of hanging.
            const bound = setTimeout(() => outer.proc.kill("SIGKILL"), STUCK_MS);
            const done = await outer.done;
            clearTimeout(bound);
            expect(done.stderr).not.toContain("waiting for a heavy-build slot");
            expect(done.code).toBe(0);
            expect(existsSync(ran)).toBe(true);
        },
        60_000,
    );
});
