import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { forgeBox, invocations } from "./forge-box.ts";

// Each test runs real `bin/toli` processes against a stub gh: one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

describe("toli pr create, status and list", () => {
    test("pr create refuses until the branch is on origin, then calls gh with the right arguments", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        writeFileSync(join(fb.dir, "a.txt"), "a\n");
        fb.box.ok(["commit", "app", "-m", "add a", "--", "a.txt"]);
        const create = ["pr", "create", "app", "--title", "Add a", "--body", "Adds a.", "--base", "main", "--draft"];
        const refused = fb.box.toli(create, { env: fb.env });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("branch feature is not on origin");
        expect(refused.stderr).toContain("bin/toli push app");
        expect(invocations(fb.log).filter((argv) => argv[1] === "pr")).toEqual([]);

        fb.box.ok(["push", "app"], { env: fb.env });
        writeFileSync(join(fb.dir, "b.txt"), "b\n");
        fb.box.ok(["commit", "app", "-m", "add b", "--", "b.txt"]);
        const behind = fb.box.toli(create, { env: fb.env });
        expect(behind.code).toBe(1);
        expect(behind.stderr).toContain("does not contain local HEAD");

        fb.box.ok(["push", "app"], { env: fb.env });
        expect(fb.box.ok(create, { env: fb.env })).toBe("https://github.com/acme/app/pull/12");
        const call = invocations(fb.log).find((argv) => argv[2] === "create");
        expect(call).toEqual([
            "gh",
            "pr",
            "create",
            "--head",
            "feature",
            "--title",
            "Add a",
            "--body",
            "Adds a.",
            "--base",
            "main",
            "--draft",
            "-R",
            "acme/app",
            "GITLAB_HOST=",
        ]);
        const lookup = invocations(fb.log).find((argv) => argv[2] === "list");
        expect(lookup).toEqual([
            "gh",
            "pr",
            "list",
            "--head",
            "feature",
            "--state",
            "open",
            "--json",
            "number,title,state,isDraft,headRefName,baseRefName,url",
            "-R",
            "acme/app",
            "GITLAB_HOST=",
        ]);
    });

    test("pr create refuses when an open PR already has that head, naming it; --update edits it instead", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        writeFileSync(
            join(fb.box.root, "gh-open.json"),
            JSON.stringify([
                {
                    number: 12,
                    title: "Old title",
                    state: "OPEN",
                    isDraft: false,
                    headRefName: "feature",
                    baseRefName: "main",
                    url: "https://github.com/acme/app/pull/12",
                },
            ]),
        );
        const create = ["pr", "create", "app", "--title", "New title", "--body", "New body."];
        const refused = fb.box.toli(create, { env: fb.env });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("https://github.com/acme/app/pull/12");
        expect(refused.stderr).toContain("head feature");
        expect(refused.stderr).toContain("--update");
        expect(invocations(fb.log).filter((argv) => argv[2] === "create" || argv[2] === "edit")).toEqual([]);

        const updated = fb.box.ok([...create, "--update", "--base", "main"], { env: fb.env });
        expect(updated).toContain("updated");
        expect(updated).toContain("https://github.com/acme/app/pull/12");
        expect(invocations(fb.log).filter((argv) => argv[2] === "create" || argv[2] === "edit")).toEqual([
            [
                "gh",
                "pr",
                "edit",
                "12",
                "--title",
                "New title",
                "--body",
                "New body.",
                "--base",
                "main",
                "-R",
                "acme/app",
                "GITLAB_HOST=",
            ],
        ]);
    });

    test("pr create --update with no open PR for the head is refused", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        const refused = fb.box.toli(["pr", "create", "app", "--title", "T", "--body", "B", "--update"], {
            env: fb.env,
        });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("no open pull request with head feature");
        expect(invocations(fb.log).filter((argv) => argv[2] === "create" || argv[2] === "edit")).toEqual([]);
    });

    test("pr create --head targets the named branch, whatever the checkout has checked out", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "other"]);
        writeFileSync(join(fb.dir, "o.txt"), "o\n");
        fb.box.ok(["commit", "app", "-m", "add o", "--", "o.txt"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        writeFileSync(join(fb.dir, "f.txt"), "f\n");
        fb.box.ok(["commit", "app", "-m", "add f", "--", "f.txt"]);
        // An open PR from the checked-out branch must not be touched.
        writeFileSync(
            join(fb.box.root, "gh-open.json"),
            JSON.stringify([
                {
                    number: 3,
                    title: "F",
                    state: "OPEN",
                    isDraft: false,
                    headRefName: "feature",
                    baseRefName: "main",
                    url: "https://github.com/acme/app/pull/3",
                },
            ]),
        );
        const create = ["pr", "create", "app", "--head", "other", "--title", "O", "--body", "Adds o."];
        // The stub answers every --head lookup with the file; the named head's lookup must ask for "other".
        const refused = fb.box.toli(create, { env: fb.env });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("https://github.com/acme/app/pull/3");
        const lookups = invocations(fb.log).filter((argv) => argv[2] === "list");
        expect(lookups.map((argv) => argv[argv.indexOf("--head") + 1])).toEqual(["other"]);

        writeFileSync(join(fb.box.root, "gh-open.json"), "[]");
        expect(fb.box.ok(create, { env: fb.env })).toBe("https://github.com/acme/app/pull/12");
        const call = invocations(fb.log).find((argv) => argv[2] === "create") ?? [];
        expect(call.slice(0, 5)).toEqual(["gh", "pr", "create", "--head", "other"]);
        expect(fb.box.git(fb.dir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature");

        // The named head must be pushed: a local-only branch is refused before any forge call.
        fb.box.git(fb.dir, ["branch", "local-only"]);
        const unpushed = fb.box.toli([...create.slice(0, 3), "--head", "local-only", "--title", "L", "--body", "B"], {
            env: fb.env,
        });
        expect(unpushed.code).toBe(1);
        expect(unpushed.stderr).toContain("branch local-only is not on origin");
    });

    test("pr create --head refuses a branch that exists neither locally nor on origin", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        const refused = fb.box.toli(["pr", "create", "app", "--head", "nope", "--title", "T", "--body", "B"], {
            env: fb.env,
        });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("head branch nope does not exist locally or on origin");
        expect(invocations(fb.log).filter((argv) => argv[1] === "pr")).toEqual([]);
    });

    test("gh pr status and list are normalized", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        writeFileSync(
            join(fb.box.root, "gh-view.json"),
            JSON.stringify({
                number: 12,
                title: "Add a",
                state: "OPEN",
                isDraft: false,
                headRefName: "feature",
                baseRefName: "main",
                url: "https://github.com/acme/app/pull/12",
                mergeable: "MERGEABLE",
                mergeStateStatus: "BLOCKED",
                statusCheckRollup: [
                    { __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
                    { __typename: "CheckRun", name: "lint", status: "IN_PROGRESS", conclusion: "" },
                    { __typename: "StatusContext", context: "ci/legacy", state: "SUCCESS" },
                ],
            }),
        );
        const status = JSON.parse(fb.box.ok(["pr", "status", "app", "12", "--json"], { env: fb.env }));
        expect(status).toMatchObject({
            id: "12",
            state: "open",
            mergeable: true,
            mergeDetail: "blocked",
            ci: "pending",
        });
        expect(status.checks).toEqual([
            { name: "test", state: "success" },
            { name: "lint", state: "pending" },
            { name: "ci/legacy", state: "success" },
        ]);
        const view = invocations(fb.log).find((argv) => argv[1] === "pr" && argv[2] === "view");
        expect(view?.slice(0, 4)).toEqual(["gh", "pr", "view", "12"]);
        expect(view?.slice(-3)).toEqual(["-R", "acme/app", "GITLAB_HOST="]);

        // Without an id the current branch selects the PR, which must be that branch's own.
        const viewFile = join(fb.box.root, "gh-view.json");
        writeFileSync(viewFile, JSON.stringify({ ...JSON.parse(readFileSync(viewFile, "utf8")), headRefName: "main" }));
        fb.box.ok(["pr", "status", "app"], { env: fb.env });
        expect(invocations(fb.log).filter((argv) => argv[2] === "view")[1]?.[3]).toBe("main");
        const list = fb.box.ok(["pr", "list", "app"], { env: fb.env });
        expect(list).toBe("#12\topen\tfeature -> main\tT\thttps://github.com/acme/app/pull/12");
    });

    test("glab mr create and view target the mapped host with GITLAB_HOST and --repo", () => {
        const fb = forgeBox("git@gitlab-ssh.corp.example:team/sub/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        const bodyFile = join(fb.box.root, "body.md");
        writeFileSync(bodyFile, "Body from file\n");
        const url = fb.box.ok(["pr", "create", "app", "--title", "T", "--body-file", bodyFile], { env: fb.env });
        expect(url).toBe("https://gitlab.corp.example/team/sub/app/-/merge_requests/7");
        const create = invocations(fb.log).find((argv) => argv[2] === "create");
        expect(create).toEqual([
            "glab",
            "mr",
            "create",
            "--source-branch",
            "feature",
            "--title",
            "T",
            "--description",
            "Body from file",
            "",
            "--yes",
            "--head",
            "team/sub/app",
            "-R",
            "team/sub/app",
            "GITLAB_HOST=gitlab.corp.example",
        ]);

        writeFileSync(
            join(fb.box.root, "glab-view.json"),
            JSON.stringify({
                iid: 7,
                title: "T",
                state: "opened",
                draft: false,
                source_branch: "feature",
                target_branch: "main",
                web_url: url,
                detailed_merge_status: "mergeable",
                head_pipeline: { id: 99, status: "failed" },
            }),
        );
        const status = fb.box.ok(["pr", "status", "app"], { env: fb.env });
        expect(status).toContain("state: open");
        expect(status).toContain("mergeable: yes (mergeable)");
        expect(status).toContain("ci: failure");
        expect(status).toContain("  failure pipeline 99");
        const view = invocations(fb.log).find((argv) => argv[2] === "view");
        expect(view).toEqual([
            "glab",
            "mr",
            "view",
            "feature",
            "-F",
            "json",
            "-R",
            "team/sub/app",
            "GITLAB_HOST=gitlab.corp.example",
        ]);
    });

    test("glab: an open MR for the head is refused; --update runs glab mr update on it", () => {
        const fb = forgeBox("git@gitlab-ssh.corp.example:team/sub/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        writeFileSync(
            join(fb.box.root, "glab-open.json"),
            JSON.stringify([
                {
                    iid: 7,
                    title: "T",
                    state: "opened",
                    draft: false,
                    source_branch: "feature",
                    target_branch: "main",
                    web_url: "https://gitlab.corp.example/team/sub/app/-/merge_requests/7",
                },
            ]),
        );
        const create = ["pr", "create", "app", "--title", "T2", "--body", "B2"];
        const refused = fb.box.toli(create, { env: fb.env });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("https://gitlab.corp.example/team/sub/app/-/merge_requests/7");
        expect(invocations(fb.log).find((argv) => argv[2] === "list")).toEqual([
            "glab",
            "mr",
            "list",
            "--source-branch",
            "feature",
            "-F",
            "json",
            "-R",
            "team/sub/app",
            "GITLAB_HOST=gitlab.corp.example",
        ]);
        expect(invocations(fb.log).filter((argv) => argv[2] === "create")).toEqual([]);

        const updated = fb.box.ok([...create, "--update"], { env: fb.env });
        expect(updated).toContain("updated");
        expect(invocations(fb.log).find((argv) => argv[2] === "update")).toEqual([
            "glab",
            "mr",
            "update",
            "7",
            "--title",
            "T2",
            "--description",
            "B2",
            "-R",
            "team/sub/app",
            "GITLAB_HOST=gitlab.corp.example",
        ]);
        expect(invocations(fb.log).filter((argv) => argv[2] === "create")).toEqual([]);
    });

    test("glab mr create addresses the forgeHost, never the ssh remote host, for the source project too", () => {
        const fb = forgeBox("git@gitlab-ssh.example.com:team/app.git");
        fb.box.ok(["project", "set", "app", "--forge", "gitlab", "--forge-host", "gitlab.example.com"]);
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        fb.box.ok(["pr", "create", "app", "--title", "T", "--body", "B"], { env: fb.env });
        const create = invocations(fb.log).find((argv) => argv[2] === "create") ?? [];
        // Without --head, glab resolves the source project from the git remotes, i.e. the ssh host.
        expect(create.slice(create.indexOf("--head"), create.indexOf("--head") + 2)).toEqual(["--head", "team/app"]);
        expect(create.slice(-3)).toEqual(["-R", "team/app", "GITLAB_HOST=gitlab.example.com"]);
        expect(create.join(" ")).not.toContain("gitlab-ssh");
    });

    test("pr create needs exactly one body source", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        const neither = fb.box.toli(["pr", "create", "app", "--title", "T"], { env: fb.env });
        expect(neither.code).toBe(1);
        expect(neither.stderr).toContain("exactly one of --body");
    });
});
