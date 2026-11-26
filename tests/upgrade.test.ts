import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    describeInstalled,
    installedVersion,
    releaseRemote,
    upgradeBlockers,
    versionCommand,
} from "../src/release/upgrade.ts";
import { commandIn, type Sandbox, sandbox, tempDir, withSystemd } from "./helpers.ts";
import { releaseInstall as releaseCheckout } from "./release-fixture.ts";

/** The sandbox root as a release install detached at v0.1.0 (tests/release-fixture.ts), with a private data file. */
function releaseInstall(): Sandbox {
    const box = sandbox();
    releaseCheckout(box, "v0.1.0");
    mkdirSync(join(box.root, "data"));
    writeFileSync(join(box.root, "data", "preferences.md"), "private\n");
    return box;
}

const headTag = (box: Sandbox) => box.git(box.root, ["describe", "--tags", "--exact-match", "HEAD"]);

describe("bin/toli version", () => {
    test("prints the release tag the checkout sits on", () => {
        const box = releaseInstall();
        expect(box.ok(["version"])).toBe("toli v0.1.0");
        expect(JSON.parse(box.ok(["version", "--json"]))).toMatchObject({
            tag: "v0.1.0",
            version: "0.1.0",
            branch: null,
        });
    });
});

describe("bin/toli upgrade", () => {
    test("--check shows current and latest (pre-releases ignored) without moving HEAD", () => {
        const box = releaseInstall();
        const output = box.ok(["upgrade", "--check"]);
        expect(output).toContain("current: v0.1.0");
        expect(output).toContain("latest:  v0.2.0");
        expect(output).toContain("upgrade available: bin/toli upgrade");
        expect(headTag(box)).toBe("v0.1.0");
    });

    test("checks out the latest tag, runs migrate and harness sync, prints the changelog in between", () => {
        const box = releaseInstall();
        const output = box.ok(["upgrade"]);
        expect(headTag(box)).toBe("v0.2.0");
        expect(output).toContain("checked out v0.2.0");
        expect(output).toContain("fake toli migrate");
        expect(output).toContain("fake toli harness sync");
        expect(output).toContain("## v0.2.0 - 2026-10-30");
        expect(output).not.toContain("## v0.1.0");
        expect(output).toContain("toli upgraded: v0.1.0 -> v0.2.0");
        expect(readFileSync(join(box.root, "data", "preferences.md"), "utf8")).toBe("private\n");
        expect(box.ok(["upgrade"])).toContain("toli is already at v0.2.0");
    });

    test("an explicit tag, including a pre-release, is installed when it exists", () => {
        const box = releaseInstall();
        box.ok(["upgrade", "v0.3.0-rc.1"]);
        expect(headTag(box)).toBe("v0.3.0-rc.1");
    });

    test("refuses an unknown tag", () => {
        const box = releaseInstall();
        const result = box.toli(["upgrade", "v9.9.9"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("unknown release tag v9.9.9");
        expect(result.stderr).toContain("v0.2.0");
        expect(box.toli(["upgrade", "latest-please"]).stderr).toContain("is not a release tag vX.Y.Z");
        expect(headTag(box)).toBe("v0.1.0");
    });

    test("refuses when tracked files are dirty; untracked and private files do not count", () => {
        const box = releaseInstall();
        writeFileSync(join(box.root, "notes.txt"), "untracked\n");
        writeFileSync(join(box.root, "CHANGELOG.md"), "edited\n");
        const result = box.toli(["upgrade"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("tracked files have local changes");
        expect(result.stderr).toContain("CHANGELOG.md");
        expect(headTag(box)).toBe("v0.1.0");
        box.git(box.root, ["checkout", "--", "CHANGELOG.md"]);
        box.ok(["upgrade"]);
        expect(existsSync(join(box.root, "notes.txt"))).toBe(true);
    });

    test("refuses on a branch (a development clone)", () => {
        const box = releaseInstall();
        box.git(box.root, ["switch", "--quiet", "--create", "main"]);
        const result = box.toli(["upgrade"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain('HEAD is on branch "main"');
    });
});

describe("bin/toli upgrade and the installed services", () => {
    const stepsOf = (output: string): string[] => output.split("\n").filter((line) => line.startsWith("bin/toli "));

    /** A release install whose lead service and tick are installed under a systemd stub, then switched off. */
    function withServices(): { box: Sandbox; env: Record<string, string>; units: string } {
        const box = releaseInstall();
        const { env, units } = withSystemd(box);
        box.ok(["lead", "install"], { env });
        box.ok(["schedule", "install"], { env });
        rmSync(join(box.root, ".active"));
        return { box, env, units };
    }

    test("installs the lead service and the tick again, from the new code, once migrate, harness sync and peer init ran", () => {
        const { box, env } = withServices();
        const output = box.ok(["upgrade"], { env });
        expect(stepsOf(output)).toEqual([
            "bin/toli migrate",
            "bin/toli harness sync",
            "bin/toli peer init",
            "bin/toli lead install",
            "bin/toli schedule install",
        ]);
        expect(output).toContain("fake toli lead install");
        expect(output).toContain("toli upgraded: v0.1.0 -> v0.2.0");
    });

    test("installs nothing that was not installed", () => {
        const box = releaseInstall();
        expect(stepsOf(box.ok(["upgrade"]))).toEqual([
            "bin/toli migrate",
            "bin/toli harness sync",
            "bin/toli peer init",
        ]);
    });

    test("systemd units this shell cannot reach (ssh without a user bus) are named and left as they are", () => {
        const { box, env, units } = withServices();
        box.stub("systemctl", 'echo "Failed to connect to bus: No medium found" >&2; exit 1');
        const output = box.ok(["upgrade"], { env });
        expect(output).toContain(
            `toli: systemd units exist (${join(units, "toli-lead.service")}, ${join(units, "toli-tick.timer")}) but \`systemctl --user\` is not reachable from this shell`,
        );
        expect(stepsOf(output)).toEqual(["bin/toli migrate", "bin/toli harness sync", "bin/toli peer init"]);
    });

    test("ends with a warning when the lead service it left installed is not running", () => {
        const { box, env } = withServices();
        box.stub(
            "systemctl",
            `case "$2 $3" in
    "show toli-lead.service") printf 'ActiveState=failed\\nSubState=failed\\nResult=exit-code\\nExecMainStatus=203\\n' ;;
    "is-active "*) echo active ;;
esac`,
        );
        const output = box.ok(["upgrade"], { env });
        expect(output).toContain("toli upgraded: v0.1.0 -> v0.2.0");
        expect(output.split("\n").filter((line) => line.startsWith("toli: warning: "))).toEqual([
            expect.stringContaining(
                "lead: systemd lead service installed but not running (failed/failed), result exit-code, exit status 203",
            ),
            expect.stringContaining("tick: no tick recorded yet"),
        ]);
    });
});

describe("bin/toli sync on a release install", () => {
    test("follows release tags: upgrades the detached checkout to the latest tag instead of pulling", () => {
        const box = releaseInstall();
        mkdirSync(join(box.root, "config"));
        writeFileSync(join(box.root, "config", "machine.json"), '{ "name": "w1", "role": "coordinator" }\n');
        const output = box.ok(["sync"]);
        expect(output).toContain("w1: release install (detached HEAD): bin/toli upgrade");
        expect(output).toContain("toli upgraded: v0.1.0 -> v0.2.0");
        expect(headTag(box)).toBe("v0.2.0");
        expect(box.ok(["sync"])).toContain("toli is already at v0.2.0");
    });
});

describe("version and upgrade checks in process", () => {
    test("describe the install, its release remote, and what blocks an upgrade", () => {
        const box = releaseInstall();
        const version = commandIn(box.root, versionCommand);
        expect(version([])).toBe("toli v0.1.0");
        expect(JSON.parse(version(["--json"]))).toMatchObject({ tag: "v0.1.0", version: "0.1.0", branch: null });
        expect(releaseRemote(box.root)).toBe("origin");
        expect(upgradeBlockers(box.root)).toEqual([]);

        writeFileSync(join(box.root, "CHANGELOG.md"), "edited\n");
        box.git(box.root, ["switch", "--quiet", "--create", "main"]);
        const installed = installedVersion(box.root);
        expect(installed).toMatchObject({ tag: "v0.1.0", branch: "main" });
        expect(describeInstalled({ ...installed, tag: null })).toBe(`0.1.0 (untagged: main @ ${installed.commit})`);
        expect(describeInstalled({ ...installed, tag: null, branch: null })).toContain("(untagged: detached @");
        expect(upgradeBlockers(box.root)).toEqual([
            "tracked files have local changes; commit or move them first:\n  M CHANGELOG.md",
            'HEAD is on branch "main"; upgrade moves release installs (detached at a vX.Y.Z tag). On a development clone use git directly.',
        ]);
        expect(() => installedVersion(tempDir("not-git"))).toThrow("is not a git checkout");
    });
});
