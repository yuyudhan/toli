import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { domainLabel, emailParts, hostParts, urlNames } from "../src/forge/issue-names.ts";
import { type Sandbox, sandbox } from "./helpers.ts";

describe("issue names: parts of machine, peer and person names", () => {
    test("a peer or host name splits on dashes: the person's name goes, the device words stay", () => {
        const parts = hostParts("macOS-Tamsin-MacBook-Pro");
        expect(parts).toContain("macOS-Tamsin-MacBook-Pro");
        expect(parts).toContain("Tamsin");
        for (const word of ["macOS", "MacBook", "Pro"]) expect(parts).not.toContain(word);
        expect(hostParts("ronan-mac")).toContain("ronan");
        expect(hostParts("ronan-mac")).not.toContain("mac");
    });

    test("a possessive host label (Tamsins-MacBook-Pro.local) also names the person", () => {
        expect(hostParts("Tamsins-MacBook-Pro.local")).toEqual(expect.arrayContaining(["Tamsins", "Tamsin"]));
    });

    test("a device word glued to a person's name (ronanmac, danambp) leaves the person's name", () => {
        expect(hostParts("ronanmac")).toEqual(expect.arrayContaining(["ronanmac", "ronan"]));
        expect(hostParts("danambp")).toContain("dana");
        expect([...new Set(hostParts("imac"))]).toEqual(["imac"]);
    });

    test("toli's own command words are never names, even for a peer called issue", () => {
        expect([...new Set(hostParts("issue"))]).toEqual([]);
        expect(hostParts("fleet-mara")).toEqual(expect.arrayContaining(["mara"]));
        expect(hostParts("fleet-mara")).not.toContain("fleet");
    });

    test("short pieces and digits are not names", () => {
        expect([...new Set(hostParts("m1"))]).toEqual(["m1"]);
        expect(hostParts("box-7-a")).not.toEqual(expect.arrayContaining(["7", "a"]));
    });

    test("an email gives its address and local part, and its domain's name unless it is a public mail provider", () => {
        const personal = emailParts("dana@gmail.com");
        expect(personal).toEqual(expect.arrayContaining(["dana@gmail.com", "dana"]));
        expect(personal).not.toContain("gmail");
        expect(emailParts("dana@acme-corp.io")).toEqual(
            expect.arrayContaining(["dana@acme-corp.io", "dana", "acme-corp"]),
        );
    });

    test("a host's name is the label before its suffix, not a forge's own or a public host", () => {
        expect(domainLabel("forge.orchardco.io")).toEqual(["orchardco"]);
        expect(domainLabel("git.acme.co.uk:2222")).toEqual(["acme"]);
        expect(domainLabel("github.com")).toEqual([]);
        expect(domainLabel("bitbucket.org")).toEqual([]);
        expect(domainLabel("localhost")).toEqual([]);
    });

    test("a repository URL names its owner or workspace, groups and repository, not toli's own", () => {
        expect(urlNames("git@bitbucket.org:acmecode/ledgerx.git")).toEqual(
            expect.arrayContaining(["acmecode", "ledgerx"]),
        );
        expect(urlNames("https://forge.orchardco.io/grp/sub/ledgerx.git")).toEqual(
            expect.arrayContaining(["orchardco", "grp", "sub", "ledgerx"]),
        );
        expect(urlNames("https://token@git.acme.io/scm/KEY/repo.git")).toEqual(
            expect.arrayContaining(["KEY", "repo", "acme"]),
        );
        expect(urlNames("https://token@git.acme.io/scm/KEY/repo.git")).not.toContain("scm");
        expect(urlNames("https://github.com/yuyudhan/toli.git")).toEqual([]);
    });
});

describe("bin/toli issue: names toli finds on the machine", () => {
    const issue = (box: Sandbox, body: string): string =>
        box.ok(["issue", "Digest reports a wrong project list", "--dry-run", "--body", body]);

    test("the owner of every registered repository and the forge host's domain are names", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        mkdirSync(join(box.root, "data"), { recursive: true });
        const entry = (name: string, url: string): Record<string, string> => ({
            name,
            url,
            mode: "commit",
            addedAt: "2026-01-01T00:00:00.000Z",
            workspace: "same-branch",
        });
        writeFileSync(
            join(box.root, "data", "projects.json"),
            JSON.stringify({
                projects: [
                    entry("ledgerx", "git@bitbucket.org:acmecode/ledgerx.git"),
                    entry("pay", "https://forge.orchardco.io/grp/pay.git"),
                ],
            }),
        );
        const out = issue(box, "the acmecode workspace on bitbucket and orchardco's fleet list are wrong");
        expect(out).toContain("the <name> workspace on bitbucket and <name>'s fleet list are wrong");
    });

    test("projects other machines reported to fleet status are names too", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        mkdirSync(join(box.root, "state"), { recursive: true });
        writeFileSync(
            join(box.root, "state", "fleet-seen.json"),
            JSON.stringify({
                "orchard-2": { machine: "orchard-2", projects: ["garuda", "ledgerline"], verifyOnly: ["audit"] },
            }),
        );
        const out = issue(box, "fleet status lists garuda, ledgerline and audit on orchard-2 without their branches");
        expect(out).toContain("fleet status lists <name>, <name> and <name> on <name> without their branches");
    });

    test("a peer called issue does not wipe the word, and a person inside a peer's name goes", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        writeFileSync(
            join(box.root, "config", "peers.json"),
            JSON.stringify({
                peers: [
                    { name: "issue", status: "active" },
                    { name: "macOS-Tamsin-MacBook-Pro", status: "active" },
                ],
            }),
        );
        const out = issue(box, "Tamsin's laptop ran `bin/toli issue` and src/forge/issue-names.ts is wrong");
        expect(out).toContain("<name>'s laptop ran `bin/toli issue` and src/forge/issue-names.ts is wrong");
    });

    test.skipIf(process.getuid?.() === 0)("an unreadable secrets folder does not crash the report", () => {
        const box = sandbox();
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        const secrets = join(box.root, "secrets");
        mkdirSync(secrets);
        writeFileSync(join(box.root, "config", "redact.json"), JSON.stringify({ secretsDirs: [secrets] }));
        chmodSync(secrets, 0o000);
        try {
            const result = box.toli([
                "issue",
                "Digest reports a wrong list",
                "--dry-run",
                "--body",
                "the list is wrong again",
            ]);
            expect(result.code).toBe(0);
            expect(result.stdout).toContain("the list is wrong again");
            expect(result.stderr).not.toContain("    at ");
        } finally {
            chmodSync(secrets, 0o700);
        }
    });
});
