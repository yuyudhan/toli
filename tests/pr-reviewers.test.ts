import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BitbucketClient } from "../src/forge/bitbucket.ts";
import { type ForgeBox, forgeBox, invocations, pushFeature } from "./forge-box.ts";

// The gh/glab tests run real `bin/toli` processes against stub CLIs: one bun start under load can use up Bun's 5 s.
setDefaultTimeout(60_000);

/** The `gh api` / `glab api` answers for one test: a shell script run with the api call's arguments. */
function apiStub(fb: ForgeBox, cli: "gh" | "glab", script: string): void {
    writeFileSync(join(fb.box.root, `${cli}-api`), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

const GH_USERS = `case " $* " in
    *" users/alice-dev "*) echo '{"login":"alice-dev"}';;
    *" graphql "*) case " $* " in
        *" q=Jane Roe "*) echo '{"data":{"repository":{"assignableUsers":{"nodes":[{"login":"jroe","name":"Jane Roe"},{"login":"jroe2","name":"Jane Roe-Smith"}]}}}}';;
        *) echo '{"data":{"repository":{"assignableUsers":{"nodes":[]}}}}';;
    esac;;
    *" search/users "*) case " $* " in
        *" q=lee@example.com in:email "*) echo '{"items":[{"login":"lhart"}]}';;
        *) echo '{"items":[]}';;
    esac;;
    *) echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
esac`;

describe("pr create --reviewer on GitHub and GitLab", () => {
    test("resolves logins, names and emails to GitHub logins; a team passes as given; --update adds", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        pushFeature(fb);
        apiStub(fb, "gh", GH_USERS);
        const create = ["pr", "create", "app", "--title", "T", "--body", "B"];
        const reviewers = ["--reviewer", "alice-dev", "--reviewer", "Jane Roe", "--reviewer", "lee@example.com"];
        fb.box.ok([...create, ...reviewers, "--reviewer", "acme/core"], { env: fb.env });
        const created = invocations(fb.log).find((argv) => argv[2] === "create") ?? [];
        expect(created.slice(created.indexOf("--reviewer"))).toEqual([
            "--reviewer",
            "alice-dev",
            "--reviewer",
            "jroe",
            "--reviewer",
            "lhart",
            "--reviewer",
            "acme/core",
            "-R",
            "acme/app",
            "GITLAB_HOST=",
        ]);

        fb.box.ok([...create, "--update", "--reviewer", "Jane Roe"], { env: fb.env });
        const edit = invocations(fb.log).find((argv) => argv[2] === "edit") ?? [];
        expect(edit.slice(-5)).toEqual(["--add-reviewer", "jroe", "-R", "acme/app", "GITLAB_HOST="]);
    });

    test("names every reviewer that does not resolve and opens nothing", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        pushFeature(fb);
        apiStub(fb, "gh", GH_USERS);
        const asked = ["alice-dev", "Nobody Here", "ghost", "nobody@example.com"].flatMap((name) => [
            "--reviewer",
            name,
        ]);
        const refused = fb.box.toli(["pr", "create", "app", "--title", "T", "--body", "B", ...asked], { env: fb.env });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain('"Nobody Here" matches no');
        expect(refused.stderr).toContain('"ghost" matches no');
        expect(refused.stderr).toContain('"nobody@example.com" matches no');
        expect(refused.stderr).not.toContain('"alice-dev"');
        expect(invocations(fb.log).filter((argv) => argv[1] === "pr")).toEqual([]);
    });

    test("a reviewer the forge refuses is named with what it resolved to", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        pushFeature(fb);
        apiStub(fb, "gh", GH_USERS);
        writeFileSync(join(fb.box.root, "gh-create-err"), "could not request reviewer: 'jroe' cannot review\n");
        const create = ["pr", "create", "app", "--title", "T", "--body", "B", "--reviewer", "Jane Roe"];
        const refused = fb.box.toli(create, { env: fb.env });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain("could not request reviewer: 'jroe' cannot review");
        expect(refused.stderr).toContain('the request asked for reviewers "Jane Roe" -> jroe');
    });

    test("glab: names and numeric ids resolve to usernames; --update adds them", () => {
        const fb = forgeBox("git@gitlab-ssh.corp.example:team/sub/app.git");
        pushFeature(fb);
        apiStub(
            fb,
            "glab",
            `case " $* " in
    *" users?search=Jane%20Roe&per_page=100 "*) echo '[{"id":7,"username":"jroe","name":"Jane Roe"},{"id":8,"username":"jroe2","name":"Jane Roe-Smith"}]';;
    *" users/42 "*) echo '{"id":42,"username":"lhart","name":"Lee Hart"}';;
    *) echo "glab: 404 Not Found (HTTP 404)" >&2; exit 1;;
esac`,
        );
        const create = ["pr", "create", "app", "--title", "T", "--body", "B", "--reviewer", "Jane Roe"];
        fb.box.ok([...create, "--reviewer", "42"], { env: fb.env });
        const created = invocations(fb.log).find((argv) => argv[2] === "create") ?? [];
        expect(created.slice(created.indexOf("--yes"))).toEqual([
            "--yes",
            "--head",
            "team/sub/app",
            "--reviewer",
            "jroe",
            "--reviewer",
            "lhart",
            "-R",
            "team/sub/app",
            "GITLAB_HOST=gitlab.corp.example",
        ]);
        expect(invocations(fb.log).find((argv) => argv[1] === "api")).toEqual([
            "glab",
            "api",
            "--hostname",
            "gitlab.corp.example",
            "users?search=Jane%20Roe&per_page=100",
            "GITLAB_HOST=gitlab.corp.example",
        ]);

        fb.box.ok([...create, "--update"], { env: fb.env });
        const update = invocations(fb.log).find((argv) => argv[2] === "update") ?? [];
        expect(update.slice(-5)).toEqual([
            "--reviewer",
            "+jroe",
            "-R",
            "team/sub/app",
            "GITLAB_HOST=gitlab.corp.example",
        ]);
    });
});

type Recorded = { method: string; path: string; body: unknown };
const requests: Recorded[] = [];
let server: Bun.Server<undefined>;
let api = "";
const savedApi = process.env.TOLI_BITBUCKET_API;
const CREDENTIALS = { email: "bob@example.com", token: "tok", source: "test" };

/** Workspace ws's members, two of them with the same display name; served over two pages. */
const MEMBERS = [
    { user: { display_name: "Jane Roe", nickname: "jroe", account_id: "557058:j1", uuid: "{1111}" } },
    { user: { display_name: "Sam Poe", nickname: "spoe", account_id: "557058:s1", uuid: "{2222}" } },
    { user: { display_name: "Sam Poe", nickname: "spoe2", account_id: "557058:s2", uuid: "{3333}" } },
];

/** The members endpoint: an email `q` matches lee@example.com only, as for a workspace admin's token. */
function members(url: URL): Response {
    const q = url.searchParams.get("q");
    if (q !== null) {
        const lee = { user: { display_name: "Lee Hart", nickname: "lhart", account_id: "557058:l1" } };
        return Response.json({ values: q === 'user.email="lee@example.com"' ? [lee] : [] });
    }
    if (url.searchParams.get("page") === "2") return Response.json({ values: MEMBERS.slice(1) });
    return Response.json({ values: MEMBERS.slice(0, 1), next: `${api}/workspaces/ws/members?pagelen=100&page=2` });
}

/** Pull request 5, from feature, with one reviewer already. */
const PR = {
    id: 5,
    state: "OPEN",
    source: { branch: { name: "feature" } },
    destination: { branch: { name: "main" } },
    links: { html: { href: "https://bitbucket.org/ws/app/pull-requests/5" } },
    reviewers: [{ display_name: "Old Hand", account_id: "557058:o1" }],
};

beforeAll(() => {
    server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        async fetch(request) {
            const url = new URL(request.url);
            const text = await request.text();
            requests.push({
                method: request.method,
                path: `${url.pathname}${url.search}`,
                body: text === "" ? null : JSON.parse(text),
            });
            if (url.pathname === "/2.0/workspaces/ws/members") return members(url);
            // The author's account id among the reviewers: Bitbucket refuses the pull request, naming the reason.
            if (text.includes('"account_id":"557058:a1"')) {
                const why = "Example User is the author and cannot be included as a reviewer.";
                return Response.json(
                    { type: "error", error: { message: "Bad request", fields: { reviewers: [why] } } },
                    { status: 400 },
                );
            }
            if (url.pathname.startsWith("/2.0/repositories/ws/app/pullrequests")) return Response.json(PR);
            return Response.json({ error: { message: "unexpected" } }, { status: 500 });
        },
    });
    api = `http://127.0.0.1:${server.port}/2.0`;
    process.env.TOLI_BITBUCKET_API = api;
});

afterAll(() => {
    server.stop(true);
    if (savedApi === undefined) delete process.env.TOLI_BITBUCKET_API;
    else process.env.TOLI_BITBUCKET_API = savedApi;
});

afterEach(() => {
    requests.length = 0;
});

describe("Bitbucket reviewers", () => {
    test("resolve by display name, nickname, account id or email to account ids, sent on create", async () => {
        const client = new BitbucketClient("ws/app", CREDENTIALS);
        const reviewers = await client.resolveReviewers(["Jane Roe", "spoe2", "557058:s1", "lee@example.com", "jroe"]);
        expect(reviewers).toEqual([
            { asked: "Jane Roe", id: "557058:j1" },
            { asked: "spoe2", id: "557058:s2" },
            { asked: "557058:s1", id: "557058:s1" },
            { asked: "lee@example.com", id: "557058:l1" },
        ]);
        expect(requests.map((request) => request.path)).toEqual([
            "/2.0/workspaces/ws/members?pagelen=100",
            "/2.0/workspaces/ws/members?pagelen=100&page=2",
            `/2.0/workspaces/ws/members?q=${encodeURIComponent('user.email="lee@example.com"')}`,
        ]);
        requests.length = 0;
        await client.create({ title: "T", body: "B", head: "feature", draft: false, reviewers });
        expect(requests[0]?.body).toMatchObject({
            reviewers: [
                { account_id: "557058:j1" },
                { account_id: "557058:s2" },
                { account_id: "557058:s1" },
                { account_id: "557058:l1" },
            ],
        });
    });

    test("every reviewer that matches no member, or several, is named", async () => {
        const failure = await new BitbucketClient("ws/app", CREDENTIALS)
            .resolveReviewers(["Jane Roe", "Nobody Here", "Sam Poe", "nobody@example.com"])
            .then(
                () => undefined,
                (error: unknown) => String(error),
            );
        expect(failure).toContain('"Nobody Here" matches no');
        expect(failure).toContain('"Sam Poe" matches several accounts (557058:s1, 557058:s2)');
        expect(failure).toContain('"nobody@example.com" matches no');
        expect(failure).not.toContain('"Jane Roe"');
    });

    test("update adds the reviewers to the ones the pull request already has", async () => {
        const reviewers = [{ asked: "Jane Roe", id: "557058:j1" }];
        const req = { title: "T", body: "B", head: "feature", draft: false, reviewers };
        await new BitbucketClient("ws/app", CREDENTIALS).update("5", req);
        expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
            "GET /2.0/repositories/ws/app/pullrequests/5",
            "PUT /2.0/repositories/ws/app/pullrequests/5",
        ]);
        expect(requests[1]?.body).toMatchObject({
            reviewers: [{ account_id: "557058:o1" }, { account_id: "557058:j1" }],
        });
    });

    test("a reviewer Bitbucket refuses is named with its reason", async () => {
        const reviewers = [{ asked: "Example User", id: "557058:a1" }];
        const failure = await new BitbucketClient("ws/app", CREDENTIALS)
            .create({ title: "T", body: "B", head: "feature", draft: false, reviewers })
            .then(
                () => undefined,
                (error: unknown) => String(error),
            );
        expect(failure).toContain("HTTP 400 Bad request");
        expect(failure).toContain("(reviewers: Example User is the author and cannot be included as a reviewer.)");
    });
});
