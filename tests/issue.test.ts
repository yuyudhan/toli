import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

// A token shaped like a GitHub personal access token, built here so no scanner reads this file as holding one.
const GH_TOKEN = ["gh", "p_", "A1b2C3d4E5".repeat(4)].join("");

type IssueBox = { box: Sandbox; log: string };

/**
 * A sandbox on machine `build-box-7` whose fake `gh` logs its argv and the body file (and the modes of the file and its
 * folder), answers `auth status` with `authCode` and `issue create` with `createCode`. `authCode` null: no gh at all.
 */
function issueBox(authCode: number | null, createCode = 0): IssueBox {
    const box = sandbox();
    box.ok(["init", "--name", "build-box-7", "--role", "coordinator"]);
    writeFileSync(join(box.root, "config", "persona.json"), JSON.stringify({ userFirstName: "Alice" }));
    writeFileSync(
        join(box.root, "config", "fleet.json"),
        JSON.stringify({ machines: [{ name: "orchard-2", ssh: "carol@10.9.8.7", root: "/srv/people/carol/toli" }] }),
    );
    const log = join(box.root, "gh.log");
    if (authCode !== null)
        box.stub(
            "gh",
            `{ printf '%s\\n' "$@"; echo ---; } >> "${log}"
case "$1 $2" in
    "auth status") exit ${authCode};;
    "issue create")
        while [ $# -gt 0 ]; do
            if [ "$1" = "--body-file" ]; then
                { echo "BODYFILE $2"; ls -ld "$2" | cut -c1-10; ls -ld "$(dirname "$2")" | cut -c1-10; cat "$2"; echo; echo ---; } >> "${log}"
            fi
            shift
        done
        if [ ${createCode} -ne 0 ]; then echo "GraphQL: rate limited" >&2; exit ${createCode}; fi
        echo "Creating issue in yuyudhan/toli"
        echo "https://github.com/yuyudhan/toli/issues/42";;
esac`,
        );
    return { box, log };
}

const ghLog = (log: string): string => (existsSync(log) ? readFileSync(log, "utf8") : "");

type TaskJson = { id: string; project: string; title: string; notes: string[] };
const tasks = (box: Sandbox): TaskJson[] => JSON.parse(box.ok(["task", "list", "--json"])) as TaskJson[];

describe("bin/toli issue: filing through gh", () => {
    test("files a redacted issue on toli's repository, the body in a private file, and prints its URL last", () => {
        const { box, log } = issueBox(0);
        const out = box.ok([
            "issue",
            "Digest crashes on build-box-7",
            "--body",
            `Alice hit it in /home/alice/code/x with ${GH_TOKEN} on 10.0.0.5; carol@10.9.8.7 saw orchard-2 too`,
        ]);
        expect(out.split("\n").at(-1)).toBe("https://github.com/yuyudhan/toli/issues/42");
        expect(out).toContain("redacted 7 items");
        const calls = ghLog(log);
        expect(calls).toContain("auth\nstatus\n--hostname\ngithub.com\n");
        expect(calls).toContain(
            "issue\ncreate\n--repo\ngithub.com/yuyudhan/toli\n--title\nDigest crashes on <name>\n--body-file\n",
        );
        expect(calls).toContain("<name> hit it in <path> with <secret> on <ip>; <email> saw <name> too");
        for (const leak of [GH_TOKEN, "alice", "10.0.0.5", "carol", "build-box-7", "orchard-2"])
            expect(calls.toLowerCase()).not.toContain(leak.toLowerCase());
        expect(calls).not.toContain("--body\n");
        expect(tasks(box)).toEqual([]);
    });

    test("the body file is private (0600 in a 0700 folder) and removed afterwards, even when gh fails", () => {
        const ok = issueBox(0);
        ok.box.ok(["issue", "Digest crashes", "--body", "every morning at nine"]);
        const calls = ghLog(ok.log);
        expect(calls).toContain("-rw-------\ndrwx------\n");
        const bodyFile = /BODYFILE (\S+)/.exec(calls)?.[1] ?? "";
        expect(bodyFile).not.toBe("");
        expect(existsSync(bodyFile)).toBe(false);
        expect(existsSync(dirname(bodyFile))).toBe(false);

        const failing = issueBox(0, 1);
        const result = failing.box.toli(["issue", "Digest crashes", "--body", "every morning at nine"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("gh issue create failed (exit 1): GraphQL: rate limited");
        const failedFile = /BODYFILE (\S+)/.exec(ghLog(failing.log))?.[1] ?? "";
        expect(failedFile).not.toBe("");
        expect(existsSync(failedFile)).toBe(false);
        expect(tasks(failing.box)).toEqual([]);
    });

    test("the title and body reach gh as argv and a file, never through a shell", () => {
        const { box, log } = issueBox(0);
        const title = "Digest fails $(touch pwned) `touch pwned2` \"x\" 'y'; rm -rf * | tee z";
        box.ok(["issue", title, "--body", "steps: run $(touch pwned3) twice"]);
        const calls = ghLog(log).split("\n");
        expect(calls[calls.indexOf("--title") + 1]).toBe(title);
        expect(ghLog(log)).toContain("steps: run $(touch pwned3) twice");
        for (const name of ["pwned", "pwned2", "pwned3", "z"]) expect(existsSync(join(box.root, name))).toBe(false);
    });

    test("always files on github.com's yuyudhan/toli, whatever GH_HOST and GH_REPO say", () => {
        const { box, log } = issueBox(0);
        box.ok(["issue", "Digest crashes", "--body", "every morning at nine"], {
            env: { GH_HOST: "ghe.example.test", GH_REPO: "someone/else" },
        });
        const calls = ghLog(log);
        expect(calls).toContain("--repo\ngithub.com/yuyudhan/toli\n");
        expect(calls).toContain("--hostname\ngithub.com\n");
    });

    test("reads the body from --body-file, and needs exactly one body source", () => {
        const { box, log } = issueBox(0);
        const file = join(box.root, "body.md");
        writeFileSync(file, "Steps: run the digest twice.\n");
        expect(box.ok(["issue", "Digest crashes", "--body-file", file])).toContain("/issues/42");
        expect(ghLog(log)).toContain("Steps: run the digest twice.");
        const neither = box.toli(["issue", "Digest crashes"]);
        expect(neither.code).toBe(1);
        expect(neither.stderr).toContain("exactly one of --body <text> or --body-file <file>");
        expect(box.toli(["issue", "Digest crashes", "--body", "x", "--body-file", file]).code).toBe(1);
        const missing = box.toli(["issue", "Digest crashes", "--body-file", join(box.root, "nope.md")]);
        expect(missing.code).toBe(1);
        expect(missing.stderr).toContain("does not exist");
    });

    test("names registered projects, fleet machines and the persona's first name are redacted", () => {
        const { box, log } = issueBox(0);
        withProject(box, "acme-billing");
        box.ok(["issue", "Task add fails for acme-billing", "--body", "Alice ran it on orchard-2 after the sync"]);
        const calls = ghLog(log);
        expect(calls).toContain("--title\nTask add fails for <name>\n");
        expect(calls).toContain("<name> ran it on <name> after the sync");
    });

    test("the machine's own redaction rules (config/redact.json) apply to a report too", () => {
        const { box, log } = issueBox(0);
        writeFileSync(
            join(box.root, "config", "redact.json"),
            JSON.stringify({ rules: [{ name: "ticket", pattern: "TKT-[0-9]{6}" }], secretsDirs: [] }),
        );
        box.ok(["issue", "Digest crashes", "--body", "see TKT-123456 for the digest crash"]);
        const calls = ghLog(log);
        expect(calls).toContain("see <secret> for the digest crash");
        expect(calls).not.toContain("TKT-123456");
    });
});

describe("bin/toli issue: --dry-run", () => {
    test("prints the redacted title and body and files nothing, here or on GitHub", () => {
        const { box, log } = issueBox(0);
        const out = box.ok([
            "issue",
            "Digest crashes on build-box-7",
            "--dry-run",
            "--body",
            `Alice used ${GH_TOKEN} to push the digest`,
        ]);
        expect(out).toContain("dry run: nothing was filed");
        expect(out).toContain("title: Digest crashes on <name>");
        expect(out).toContain("<name> used <secret> to push the digest");
        expect(out).not.toContain(GH_TOKEN);
        expect(ghLog(log)).toBe("");
        expect(tasks(box)).toEqual([]);
    });

    test("still refuses a report with nothing useful left", () => {
        const { box } = issueBox(0);
        const result = box.toli(["issue", "Digest crashes", "--dry-run", "--body", "alice@example.com 10.0.0.1"]);
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("nothing useful is left of the body");
    });
});

describe("bin/toli issue: without a working gh", () => {
    test("no gh on PATH: a local toli task is filed instead, and the command says so", () => {
        const { box } = issueBox(null);
        const out = box.ok(["issue", "Digest crashes on build-box-7", "--body", "Alice saw it at /home/alice/x"], {
            env: { PATH: [box.stubs, dirname(process.execPath)].join(":") },
        });
        expect(out).toContain("gh not found on PATH");
        expect(out).toContain("filed locally as T1 (project toli)");
        expect(tasks(box).map(({ project, title, notes }) => ({ project, title, notes }))).toEqual([
            { project: "toli", title: "Digest crashes on <name>", notes: ["<name> saw it at <path>"] },
        ]);
    });

    test("gh not logged in: a local toli task, and no issue is ever created", () => {
        const { box, log } = issueBox(1);
        const out = box.ok(["issue", "Digest crashes", "--body", "every morning at nine"]);
        expect(out).toContain("gh not authenticated for github.com");
        expect(out).toContain("filed locally as T1 (project toli)");
        expect(ghLog(log)).not.toContain("issue\ncreate");
        expect(tasks(box)).toHaveLength(1);
    });
});

describe("bin/toli issue: refusals", () => {
    test("refuses, filing nothing anywhere, when redaction leaves nothing useful", () => {
        const { box, log } = issueBox(0);
        const title = box.toli(["issue", `${GH_TOKEN} build-box-7`, "--body", "the digest crashes"]);
        expect(title.code).toBe(1);
        expect(title.stderr).toContain("nothing useful is left of the title after redaction");
        const body = box.toli(["issue", "Digest crashes", "--body", "alice@example.com 10.0.0.1"]);
        expect(body.code).toBe(1);
        expect(body.stderr).toContain("nothing useful is left of the body after redaction");
        expect(ghLog(log)).toBe("");
        expect(tasks(box)).toEqual([]);
    });

    test("the refusal does not echo the redacted-away text", () => {
        const { box } = issueBox(0);
        const result = box.toli(["issue", `${GH_TOKEN} build-box-7`, "--body", "the digest crashes"]);
        expect(result.stderr + result.stdout).not.toContain(GH_TOKEN);
    });
});
