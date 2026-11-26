import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseRemote } from "../src/forge/forge.ts";
import { type ForgeBox, forgeBox, invocations, pointOrigin } from "./forge-box.ts";

const REAL_GIT = Bun.which("git") as string;

function forgeJson(fb: ForgeBox): Record<string, string> {
    return JSON.parse(fb.box.ok(["forge", "app", "--json"], { env: fb.env }));
}

describe("parseRemote", () => {
    test("reads scp, ssh:// and https remotes", () => {
        expect(parseRemote("git@github.com:acme/app.git")).toEqual({ host: "github.com", path: "acme/app", ssh: true });
        expect(parseRemote("ssh://git@gitlab-ssh.corp.example:2222/team/sub/app.git")).toEqual({
            host: "gitlab-ssh.corp.example",
            path: "team/sub/app",
            ssh: true,
        });
        expect(parseRemote("https://user@bitbucket.org/ws/app.git/")).toEqual({
            host: "bitbucket.org",
            path: "ws/app",
            ssh: false,
        });
        expect(parseRemote("/local/path/app.git")).toBeNull();
    });
});

describe("toli forge detection", () => {
    test("github over https and through an ssh alias", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        expect(forgeJson(fb)).toMatchObject({ forge: "github", host: "github.com", repo: "acme/app", ready: true });
        pointOrigin(fb, "git@gh-alias:acme/app.git");
        expect(forgeJson(fb)).toMatchObject({ forge: "github", host: "github.com", remoteHost: "gh-alias" });
    });

    test("self-hosted gitlab: ssh endpoint maps to the glab host; unknown https hosts use the origin host", () => {
        const fb = forgeBox("git@gitlab-ssh.corp.example:team/sub/app.git");
        expect(forgeJson(fb)).toMatchObject({
            forge: "gitlab",
            host: "gitlab.corp.example",
            hostSource: "glab config",
            repo: "team/sub/app",
            ready: true,
        });
        const glabAuth = invocations(fb.log).find((argv) => argv[0] === "glab");
        expect(glabAuth?.slice(1, 5)).toEqual(["auth", "status", "--hostname", "gitlab.corp.example"]);
        pointOrigin(fb, "https://gitlab.corp.example/team/app.git");
        expect(forgeJson(fb)).toMatchObject({
            forge: "gitlab",
            host: "gitlab.corp.example",
            hostSource: "glab config",
        });
        pointOrigin(fb, "https://gitlab.other.example/team/app.git");
        expect(forgeJson(fb)).toMatchObject({ forge: "gitlab", host: "gitlab.other.example", hostSource: "origin" });
        pointOrigin(fb, "git@code-ssh.example.net:team/app.git");
        expect(forgeJson(fb)).toMatchObject({ forge: "gitlab", host: "code.example.net" });
    });

    test("bitbucket over ssh and https, never printing secrets", () => {
        const fb = forgeBox("git@bitbucket.org:ws/app.git");
        const env = { ...fb.env, BITBUCKET_EMAIL: "bob@example.com", BITBUCKET_API_TOKEN: "s3cret-token" };
        for (const url of ["git@bitbucket.org:ws/app.git", "https://someone@bitbucket.org/ws/app.git"]) {
            pointOrigin(fb, url);
            const output = fb.box.ok(["forge", "app"], { env });
            expect(output).toContain("forge: bitbucket");
            expect(output).toContain("repo: ws/app");
            expect(output).toContain("ready: credentials from environment (email bob@example.com)");
            expect(output).not.toContain("s3cret-token");
        }
    });

    test("overrides win over detection; unknown hosts need --forge", () => {
        const fb = forgeBox("git@git.example.org:team/app.git");
        const unknown = fb.box.toli(["forge", "app"], { env: fb.env });
        expect(unknown.code).toBe(1);
        expect(unknown.stderr).toContain("--forge github|gitlab|bitbucket");
        fb.box.ok(["project", "set", "app", "--forge", "gitlab", "--forge-host", "gitlab.example.org"]);
        expect(forgeJson(fb)).toMatchObject({ forge: "gitlab", host: "gitlab.example.org", hostSource: "forgeHost" });

        fb.box.ok(["project", "set", "app", "--forge", "none", "--forge-host", "none"]);
        pointOrigin(fb, "git@gitlab-ssh.corp.example:team/app.git");
        fb.box.ok(["project", "set", "app", "--forge-host", "other.example"]);
        expect(forgeJson(fb)).toMatchObject({ forge: "gitlab", host: "other.example", hostSource: "forgeHost" });
        fb.box.ok(["project", "set", "app", "--forge", "github", "--forge-host", "none"]);
        expect(forgeJson(fb)).toMatchObject({ forge: "github", host: "gitlab-ssh.corp.example" });
        expect(fb.box.toli(["project", "set", "app", "--forge", "svn"]).code).toBe(1);
    });
});

describe("toli push", () => {
    test("push refuses a detached HEAD and pushes only the current branch, never forced", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        const gitLog = join(fb.box.root, "git.log");
        fb.box.stub("git", `printf '%s ' "$@" >> "${gitLog}"; echo >> "${gitLog}"; exec "${REAL_GIT}" "$@"`);
        fb.box.git(fb.dir, ["checkout", "--detach"]);
        const detached = fb.box.toli(["push", "app"], { env: fb.env });
        expect(detached.code).toBe(1);
        expect(detached.stderr).toContain("detached HEAD");

        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        const pushes = readFileSync(gitLog, "utf8")
            .split("\n")
            .filter((line) => line.includes(" push "));
        expect(pushes).toEqual([`-C ${fb.dir} push -u origin refs/heads/feature:refs/heads/feature `]);
        expect(pushes.join(" ")).not.toMatch(/--force|\s-f\s|\+refs/);
        const bare = join(fb.box.root, ".origin", "app.git");
        expect(fb.box.git(bare, ["rev-parse", "feature"])).toBe(fb.box.git(fb.dir, ["rev-parse", "HEAD"]));
    });

    test("push without --word or a standing push grant is refused and never calls git push", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.ok(["project", "set", "app", "--standing-push", "no"]);
        const gitLog = join(fb.box.root, "git.log");
        fb.box.stub("git", `printf '%s ' "$@" >> "${gitLog}"; echo >> "${gitLog}"; exec "${REAL_GIT}" "$@"`);
        const gitPushes = () =>
            existsSync(gitLog)
                ? readFileSync(gitLog, "utf8")
                      .split("\n")
                      .filter((line) => line.includes(" push "))
                : [];
        const bare = join(fb.box.root, ".origin", "app.git");
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        for (const argv of [
            ["push", "app"],
            ["push", "app", "--word", "  "],
        ]) {
            const refused = fb.box.toli(argv, { env: fb.env });
            expect(refused.code).toBe(1);
            expect(refused.stderr).toContain("refusing to push app: no --word and no standing push grant");
            expect(refused.stderr).toContain("--word");
            expect(refused.stderr).toContain("bin/toli project set app --standing-push yes");
        }
        expect(gitPushes()).toEqual([]);
        expect(fb.box.git(bare, ["branch", "--list", "feature"])).toBe("");
        expect(existsSync(join(fb.box.root, "data", "pushes.jsonl"))).toBe(false);

        fb.box.ok(["push", "app", "--word", "yes, push it"], { env: fb.env });
        expect(gitPushes()).toEqual([`-C ${fb.dir} push -u origin refs/heads/feature:refs/heads/feature `]);
        expect(fb.box.git(bare, ["rev-parse", "feature"])).toBe(fb.box.git(fb.dir, ["rev-parse", "HEAD"]));

        fb.box.git(fb.dir, ["switch", "-c", "granted"]);
        fb.box.ok(["project", "set", "app", "--standing-push", "yes"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        expect(fb.box.git(bare, ["rev-parse", "granted"])).toBe(fb.box.git(fb.dir, ["rev-parse", "HEAD"]));
    });
});
