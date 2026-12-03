// `bin/toli schedule install` on systemd restarts only the timer: a tick that never exited still holds
// toli-tick.service in `activating`, and the timer starts no other tick until it does (T703). Install leaves that tick
// alone (it may be waiting on a job run) and says how to end it if it is hung.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { sandbox, withSystemd } from "./helpers.ts";

describe("schedule install with a tick still running in its service", () => {
    test("leaves it running and prints the command that ends it if it is hung", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        box.stub(
            "systemctl",
            `printf '%s\\n' "$*" >> "${join(box.root, ".systemctl")}"
if [ "$2" = show ] && [ "$3" = toli-tick.service ]; then
    printf 'ActiveState=activating\\nMainPID=4242\\nExecMainStartTimestamp=Thu 2026-12-03 17:22:23 IST\\n'
fi`,
        );
        const result = box.toli(["schedule", "install"], { env: systemd.env });
        expect(result.code).toBe(0);
        expect(result.stderr).toContain(
            "toli-tick.service is still running the tick it started at Thu 2026-12-03 17:22:23 IST, pid 4242, and its " +
                "timer starts no other tick until that one exits: if logs/tick.log shows it waits on no job run, it is " +
                "hung, and systemctl --user stop toli-tick.service ends it (the timer starts a fresh tick within a minute)",
        );
        expect(systemd.calls()).not.toContain("--user stop toli-tick.service");
    });

    test("between ticks (the service inactive) install says nothing of the kind", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        const result = box.toli(["schedule", "install"], { env: systemd.env });
        expect(result.code).toBe(0);
        expect(result.stderr).not.toContain("still running the tick");
    });
});
