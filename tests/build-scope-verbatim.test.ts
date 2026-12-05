import { describe, expect, test } from "bun:test";
import { verbatimOptions } from "../src/jawans/scope.ts";
import { scopeBox, scopeLines, start, TERMINAL_CGROUP, toliArgs } from "./build-slot-fixture.ts";

// systemd-run 254 and later expand `${name}` in the command before running it; a gate line's `${port}` reached bash
// as an empty string (T5254). The fixture's systemd-run does the same unless told `--expand-environment=no`.
describe("a command reaches its build scope as written", () => {
    test("a command's ${name} reaches its shell unchanged through build-slot's systemd scope", async () => {
        const { box, scopeLog, env } = scopeBox(TERMINAL_CGROUP);
        const result = await start(box, toliArgs("build-slot", "--", "bash", "-c", 'x=7; echo "${x}"'), env).done;
        expect(result).toMatchObject({ code: 0, stdout: "7\n" });
        expect(scopeLines(scopeLog)).toHaveLength(1);
    }, 30_000);

    test("only a systemd-run that expands ${name} (254 and later) is told not to", () => {
        expect(verbatimOptions("systemd 255 (255.4-1ubuntu8)\n+PAM +AUDIT")).toEqual(["--expand-environment=no"]);
        expect(verbatimOptions("systemd 254 (254.5-1)")).toEqual(["--expand-environment=no"]);
        // Older ones never expand and refuse the option.
        expect(verbatimOptions("systemd 252 (252.33-1~deb12u1)")).toEqual([]);
        expect(verbatimOptions("")).toEqual([]);
    });
});
