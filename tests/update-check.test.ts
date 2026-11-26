import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHECK_INTERVAL_DAYS, checkDue, SETTLE_MS, type UpdateState } from "../src/release/update-check.ts";
import { type Sandbox, sandbox } from "./helpers.ts";
import { releaseInstall as releaseCheckout } from "./release-fixture.ts";

const NOW = "2026-11-01T09:00:00.000Z";
const DAY_MS = 86_400_000;
const later = (days: number): string => new Date(Date.parse(NOW) + days * DAY_MS).toISOString();

/**
 * The sandbox root as a release install checked out detached at `installed` (tests/release-fixture.ts), with a
 * `git` wrapper that logs every ls-remote.
 */
function releaseInstall(installed = "v0.1.0"): Sandbox {
    const box = sandbox();
    releaseCheckout(box, installed);
    const realGit = Bun.which("git");
    if (realGit === null) throw new Error("git not found");
    // ls-remote is logged, and takes 2 s while a `slow` file exists in the root.
    const slow = join(box.root, "slow");
    box.stub(
        "git",
        `case "$*" in *ls-remote*) echo "$*" >> "${join(box.root, "ls-remote.log")}"; [ -f "${slow}" ] && sleep 2 ;; esac\nexec "${realGit}" "$@"`,
    );
    return box;
}

const lsRemoteCalls = (box: Sandbox): number =>
    existsSync(join(box.root, "ls-remote.log"))
        ? readFileSync(join(box.root, "ls-remote.log"), "utf8").trimEnd().split("\n").length
        : 0;

const state = (box: Sandbox): UpdateState => {
    const file = join(box.root, "state", "update-check.json");
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as UpdateState) : {};
};

describe("checkDue", () => {
    const at = new Date(NOW);
    test("due on the first run and every day after a successful check", () => {
        expect(CHECK_INTERVAL_DAYS).toBe(1);
        expect(checkDue({}, at)).toBe(true);
        expect(checkDue({ lastChecked: later(-0.5), lastAttempt: later(-0.5) }, at)).toBe(false);
        expect(checkDue({ lastChecked: later(-0.99), lastAttempt: later(-0.99) }, at)).toBe(false);
        expect(checkDue({ lastChecked: later(-1), lastAttempt: later(-1) }, at)).toBe(true);
    });

    test("a release first seen by the last check is checked again once it has settled for an hour", () => {
        const seen: UpdateState = { lastChecked: NOW, lastAttempt: NOW, latest: "v0.2.1", latestSince: NOW };
        expect(SETTLE_MS).toBe(DAY_MS / 24);
        expect(checkDue(seen, new Date(later(0.5 / 24)))).toBe(false);
        expect(checkDue(seen, new Date(later(1 / 24)))).toBe(true);
        // Once a check an hour or more after it was first seen still finds it, the daily cadence resumes.
        const settled: UpdateState = { ...seen, lastChecked: later(1 / 24), lastAttempt: later(1 / 24) };
        expect(checkDue(settled, new Date(later(2 / 24)))).toBe(false);
        expect(checkDue(settled, new Date(later(1 + 1 / 24)))).toBe(true);
    });

    test("a failed attempt (offline) is retried an hour later, not every tick", () => {
        const failed: UpdateState = { lastChecked: later(-4), lastAttempt: later(-0.5 / 24) };
        expect(checkDue(failed, at)).toBe(false);
        expect(checkDue({ ...failed, lastAttempt: later(-1 / 24) }, at)).toBe(true);
        expect(checkDue({ lastAttempt: later(-0.5 / 24) }, at)).toBe(false);
    });
});

/** A private copy of the release origin for `box`, which a test may add release tags to. */
function ownOrigin(box: Sandbox): string {
    const shared = box.git(box.root, ["remote", "get-url", "origin"]).trim();
    const copy = join(box.root, ".origin", "toli.git");
    mkdirSync(dirname(copy), { recursive: true });
    cpSync(shared, copy, { recursive: true });
    box.git(box.root, ["remote", "set-url", "origin", copy]);
    return copy;
}

/** Publish release `tag` on `origin` (on v0.2.0's commit: its changelog section is not needed here). */
function publish(box: Sandbox, origin: string, tag: string): void {
    box.git(origin, ["tag", "--annotate", tag, "--message", tag, "v0.2.0^{commit}"]);
}

describe("closely spaced releases", () => {
    const hour = 1 / 24;

    test("two releases inside an hour are told once, as the newer one, after it settled", () => {
        const box = releaseInstall();
        const origin = ownOrigin(box);
        box.ok(["update", "check"], { now: NOW });
        // The first check on a machine has nothing to compare with: what it finds is told at once.
        expect(box.ok(["digest"], { now: NOW })).toContain("Update: toli v0.2.0 is out");

        publish(box, origin, "v0.2.1");
        box.ok(["update", "check", "--due"], { now: later(1) });
        expect(state(box).latest).toBe("v0.2.1");
        expect(box.ok(["digest"], { now: later(1) })).not.toContain("Update:");

        // A second release half an hour later: the check an hour after the first sighting finds it, and waits again.
        publish(box, origin, "v0.2.2");
        box.ok(["update", "check", "--due"], { now: later(1 + hour / 2) });
        expect(state(box).latest).toBe("v0.2.1");
        box.ok(["update", "check", "--due"], { now: later(1 + hour) });
        expect(state(box).latest).toBe("v0.2.2");
        expect(box.ok(["digest"], { now: later(1 + hour) })).not.toContain("Update:");

        box.ok(["update", "check", "--due"], { now: later(1 + 2 * hour) });
        const told = box.ok(["digest"], { now: later(1 + 2 * hour) });
        expect(told).toContain("Update: toli v0.2.2 is out (installed 0.1.0)");
        expect(state(box).notified).toEqual(["v0.2.0", "v0.2.2"]);
        expect(box.ok(["digest"], { now: later(1 + 3 * hour) })).not.toContain("Update:");
        expect(lsRemoteCalls(box)).toBe(4);
    });
});

describe("bin/toli update check", () => {
    test("records the latest stable tag and its changelog; the digest tells it once, never again", () => {
        const box = releaseInstall();
        const checked = box.ok(["update", "check"], { now: NOW });
        expect(checked).toContain("v0.2.0 is available (installed 0.1.0)");
        const recorded = state(box);
        expect(recorded.latest).toBe("v0.2.0");
        expect(recorded.lastChecked).toBe(NOW);
        expect(recorded.changelog).toContain("## v0.2.0 - 2026-10-30");
        expect(recorded.changelog).toContain("Feature of v0.2.0");
        expect(recorded.changelog).not.toContain("## v0.1.0");
        expect(recorded.changelog).not.toContain("v0.3.0-rc.1");

        const first = box.ok(["digest"], { now: NOW });
        expect(first).toContain("Update: toli v0.2.0 is out (installed 0.1.0)");
        expect(first).toContain("bin/toli upgrade");
        expect(first).toContain("bin/toli update snooze v0.2.0");
        expect(first).toContain("Feature of v0.2.0");
        expect(state(box).notified).toEqual(["v0.2.0"]);

        expect(box.ok(["digest"], { now: NOW })).not.toContain("Update:");
        box.ok(["update", "check"], { now: later(3) });
        expect(box.ok(["digest"], { now: later(3) })).not.toContain("Update:");
    });

    test("offline: a failing ls-remote records nothing new and does not fail", () => {
        const box = releaseInstall();
        box.ok(["update", "check"], { now: NOW });
        const before = state(box);
        box.git(box.root, ["remote", "set-url", "origin", join(box.root, ".nowhere", "toli.git")]);
        const result = box.toli(["update", "check"], { now: later(4) });
        expect(result.code).toBe(0);
        expect(result.stdout).toContain("could not reach origin");
        const after = state(box);
        expect(after.lastChecked).toBe(before.lastChecked);
        expect(after.latest).toBe(before.latest);
        expect(after.changelog).toBe(before.changelog);
        expect(after.notified).toEqual(before.notified);

        const fresh = releaseInstall();
        fresh.git(fresh.root, ["remote", "set-url", "origin", join(fresh.root, ".nowhere", "toli.git")]);
        expect(fresh.toli(["update", "check"], { now: NOW }).code).toBe(0);
        expect(state(fresh).latest).toBeUndefined();
        expect(state(fresh).lastChecked).toBeUndefined();
        expect(fresh.ok(["digest"], { now: NOW })).not.toContain("Update:");
    });

    test("older, equal and pre-release tags are ignored", () => {
        const box = releaseInstall("v0.2.0");
        expect(box.ok(["update", "check"], { now: NOW })).toContain("up to date (installed 0.2.0, latest v0.2.0)");
        expect(state(box).latest).toBe("v0.2.0");
        expect(state(box).changelog).toBeUndefined();
        expect(box.ok(["digest"], { now: NOW })).not.toContain("Update:");
    });

    test("a snoozed version is never shown", () => {
        const box = releaseInstall();
        expect(box.ok(["update", "snooze", "v0.2.0"])).toContain("snoozed v0.2.0");
        box.ok(["update", "check"], { now: NOW });
        expect(box.ok(["digest"], { now: NOW })).not.toContain("Update:");
        expect(box.ok(["update", "status"], { now: NOW })).toContain("snoozed: v0.2.0");
        expect(box.toli(["update", "snooze", "0.2"]).stderr).toContain("is not a release tag vX.Y.Z");
    });

    test("off: no network call from the tick or a due check, and no notice; on resumes", () => {
        const box = releaseInstall();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["update", "check"], { now: NOW });
        expect(lsRemoteCalls(box)).toBe(1);
        box.ok(["update", "off"]);
        expect(JSON.parse(readFileSync(join(box.root, "config", "updates.json"), "utf8"))).toMatchObject({
            check: false,
        });
        box.ok(["update", "check", "--due"], { now: later(4) });
        box.ok(["job", "tick"], { now: later(4) });
        expect(box.toli(["update", "check"], { now: later(4) }).stderr).toContain("update checks are off");
        expect(box.ok(["digest"], { now: later(4) })).not.toContain("Update:");
        Bun.sleepSync(500);
        expect(lsRemoteCalls(box)).toBe(1);
        expect(box.ok(["update", "status"], { now: later(4) })).toContain("update check: off");
        box.ok(["update", "on"]);
        box.ok(["update", "check", "--due"], { now: later(4) });
        expect(lsRemoteCalls(box)).toBe(2);
    });

    test("a due check runs only when due", () => {
        const box = releaseInstall();
        box.ok(["update", "check", "--due"], { now: NOW });
        box.ok(["update", "check", "--due"], { now: later(0.5) });
        expect(lsRemoteCalls(box)).toBe(1);
        box.ok(["update", "check", "--due"], { now: later(1) });
        expect(lsRemoteCalls(box)).toBe(2);
    });

    test("a development clone on a branch is told to update with git, not bin/toli upgrade", () => {
        const box = releaseInstall();
        box.git(box.root, ["switch", "--quiet", "--create", "develop"]);
        box.ok(["update", "check"], { now: NOW });
        const digest = box.ok(["digest"], { now: NOW });
        expect(digest).toContain("Update: toli v0.2.0 is out (installed 0.1.0)");
        expect(digest).toContain("development clone on branch develop");
        expect(digest).toContain("a jawan updates it with git");
        expect(digest).not.toContain("run `bin/toli upgrade`");
    });
});

describe("the tick", () => {
    // The check is a detached bin/toli run: on a loaded machine it can take tens of seconds to be scheduled and finish.
    test("starts a due check in the background without waiting for it", () => {
        const box = releaseInstall();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["job", "tick"], { now: NOW });
        const deadline = Date.now() + 60_000;
        while (state(box).lastChecked === undefined && Date.now() < deadline) Bun.sleepSync(100);
        expect(state(box).latest).toBe("v0.2.0");
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).toContain("update check: started");
    }, 90_000);

    test("never checks a root that is not a git checkout", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        box.ok(["job", "tick"], { now: NOW });
        expect(existsSync(join(box.root, "state", "update-check.json"))).toBe(false);
        expect(readFileSync(join(box.root, "logs", "tick.log"), "utf8")).not.toContain("update check");
    });
});

describe("robustness", () => {
    test("a corrupt state file never breaks the digest and the next check repairs it", () => {
        const box = releaseInstall();
        mkdirSync(join(box.root, "state"), { recursive: true });
        writeFileSync(join(box.root, "state", "update-check.json"), "{ not json");
        expect(box.toli(["digest"], { now: NOW }).code).toBe(0);
        expect(box.toli(["update", "status"], { now: NOW }).code).toBe(0);
        box.ok(["update", "check", "--due"], { now: NOW });
        expect(state(box).latest).toBe("v0.2.0");
        expect(box.ok(["digest"], { now: NOW })).toContain("Update: toli v0.2.0 is out");
    });

    test("a corrupt settings file counts as off: no network call, digest still works", () => {
        const box = releaseInstall();
        box.ok(["update", "check"], { now: NOW });
        mkdirSync(join(box.root, "config"), { recursive: true });
        writeFileSync(join(box.root, "config", "updates.json"), "{ not json");
        const digest = box.toli(["digest"], { now: NOW });
        expect(digest.code).toBe(0);
        expect(digest.stdout).not.toContain("Update:");
        expect(box.toli(["update", "check", "--due"], { now: later(4) }).code).toBe(0);
        expect(lsRemoteCalls(box)).toBe(1);
        expect(box.ok(["update", "status"], { now: later(4) })).toContain("update check: off");
        box.ok(["update", "on"]);
        box.ok(["update", "check", "--due"], { now: later(4) });
        expect(lsRemoteCalls(box)).toBe(2);
    });

    test("reading the changelog never moves a local tag of the same name", () => {
        const box = releaseInstall();
        box.git(box.root, ["switch", "--quiet", "--create", "develop"]);
        box.git(box.root, ["tag", "v0.2.0"]);
        const before = box.git(box.root, ["rev-parse", "v0.2.0"]);
        box.ok(["update", "check"], { now: NOW });
        expect(box.git(box.root, ["rev-parse", "v0.2.0"])).toBe(before);
        expect(state(box).changelog).toContain("Feature of v0.2.0");
    });

    // Like the tick test above: the detached check (here with a 2 s ls-remote) can take tens of seconds under load.
    test("the tick claims a due check before it returns, so the next tick does not start another", () => {
        const box = releaseInstall();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        writeFileSync(join(box.root, "slow"), "");
        box.ok(["job", "tick"], { now: NOW });
        expect(state(box).lastAttempt).toBe(NOW);
        box.ok(["job", "tick"], { now: NOW });
        const deadline = Date.now() + 60_000;
        while (state(box).lastChecked === undefined && Date.now() < deadline) Bun.sleepSync(100);
        expect(state(box).latest).toBe("v0.2.0");
        expect(lsRemoteCalls(box)).toBe(1);
    }, 90_000);
});
