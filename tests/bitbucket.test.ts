import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { BitbucketClient, bitbucketCredentials, parseDotenv } from "../src/forge/bitbucket.ts";
import { tempDir } from "./helpers.ts";

type Recorded = { method: string; path: string; auth: string | null; body: unknown };

const ENV_KEYS = [
    "BITBUCKET_EMAIL",
    "BITBUCKET_USERNAME",
    "BITBUCKET_API_TOKEN",
    "TOLI_BITBUCKET_API",
    "TOLI_ROOT",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_NOSYSTEM",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
const requests: Recorded[] = [];
let server: Bun.Server<undefined>;
let api = "";

/** Each pull request's description; pull request 6 has none at all, as an entry may lack the field. */
const DESCRIPTIONS: Record<number, string> = { 5: "Adds a.\n\n- keeps b", 7: "" };

/**
 * Pull request 6 has no `author`, as Bitbucket returns for a deleted account. `full`: the pull request as its own GET
 * returns it, with its description; a search page's entry here carries none.
 */
function pr(id: number, branch: string, full = true) {
    const description = DESCRIPTIONS[id];
    return {
        id,
        title: `PR ${id}`,
        state: "OPEN",
        draft: false,
        ...(id === 6
            ? {}
            : { author: { display_name: "Example User", nickname: "example-bot", account_id: "557058:a1" } }),
        ...(full && description !== undefined
            ? { description, summary: { raw: description, markup: "markdown", html: "" } }
            : {}),
        source: { branch: { name: branch }, commit: { hash: "abc123" } },
        destination: { branch: { name: "main" } },
        links: { html: { href: `https://bitbucket.org/ws/app/pull-requests/${id}` } },
    };
}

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
                auth: request.headers.get("authorization"),
                body: text === "" ? null : JSON.parse(text),
            });
            const repo = "/2.0/repositories/ws/app";
            if (request.method === "POST" && url.pathname === `${repo}/pullrequests`)
                return Response.json(pr(5, "feature"));
            const byId = /^\/pullrequests\/([567])$/.exec(url.pathname.slice(repo.length));
            if (byId) return Response.json(pr(Number(byId[1]), Number(byId[1]) === 6 ? "fix" : "feature"));
            if (url.pathname === `${repo}/pullrequests/404`)
                return Response.json({ error: { message: "Not found" } }, { status: 404 });
            if (url.pathname === `${repo}/pullrequests/401`) return new Response("", { status: 401 });
            if (url.pathname === `${repo}/commit/abc123/statuses` && url.searchParams.get("page") === "2")
                return Response.json({ values: [{ key: "lint", name: "lint", state: "INPROGRESS" }] });
            if (url.pathname === `${repo}/commit/abc123/statuses`)
                return Response.json({
                    values: [{ key: "build", name: "build", state: "SUCCESSFUL" }],
                    next: `${api}/repositories/ws/app/commit/abc123/statuses?pagelen=100&page=2`,
                });
            if (url.pathname === `${repo}/pullrequests` && url.searchParams.get("q"))
                return Response.json({
                    values: url.searchParams.get("q")?.includes('"feature"') ? [pr(5, "feature", false)] : [],
                });
            if (url.pathname === `${repo}/pullrequests`)
                return Response.json({ values: [pr(5, "feature"), pr(6, "fix")] });
            return Response.json({ error: { message: "unexpected" } }, { status: 500 });
        },
    });
    api = `http://127.0.0.1:${server.port}/2.0`;
});

afterAll(() => {
    server.stop(true);
});

afterEach(() => {
    requests.length = 0;
    for (const key of ENV_KEYS) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
    }
});

function useStub(): void {
    process.env.TOLI_BITBUCKET_API = api;
    process.env.BITBUCKET_EMAIL = "bob@example.com";
    process.env.BITBUCKET_API_TOKEN = "tok";
}

const BASIC = `Basic ${Buffer.from("bob@example.com:tok").toString("base64")}`;

/** A toli root with an empty `.env` and a global git config whose credential helper prints `lines`. */
function isolate(...lines: string[]): void {
    const root = tempDir("bb");
    writeFileSync(join(root, ".env"), "");
    process.env.TOLI_ROOT = root;
    const gitconfig = join(root, "gitconfig");
    const body = lines.map((line) => `echo ${line};`).join(" ") || "true;";
    writeFileSync(gitconfig, `[credential]\n\thelper = "!f() { ${body} }; f"\n`);
    process.env.GIT_CONFIG_GLOBAL = gitconfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    delete process.env.BITBUCKET_EMAIL;
    delete process.env.BITBUCKET_USERNAME;
    delete process.env.BITBUCKET_API_TOKEN;
}

describe("Bitbucket Cloud client", () => {
    test("creates a pull request with env credentials and returns its URL", async () => {
        useStub();
        const url = await new BitbucketClient("ws/app").create({
            title: "Add a",
            body: "Adds a.",
            head: "feature",
            base: "main",
            draft: true,
        });
        expect(url).toBe("https://bitbucket.org/ws/app/pull-requests/5");
        expect(requests).toEqual([
            {
                method: "POST",
                path: "/2.0/repositories/ws/app/pullrequests",
                auth: BASIC,
                body: {
                    title: "Add a",
                    description: "Adds a.",
                    source: { branch: { name: "feature" } },
                    destination: { branch: { name: "main" } },
                    draft: true,
                },
            },
        ]);
    });

    test("status reads the PR, then every page of its commit statuses", async () => {
        useStub();
        const status = await new BitbucketClient("ws/app").status({ id: "5" });
        expect(status).toMatchObject({ id: "5", state: "open", source: "feature", target: "main", ci: "pending" });
        expect(status.author).toEqual({ name: "Example User", login: "example-bot" });
        expect(status.mergeable).toBeNull();
        expect(status.checks).toEqual([
            { name: "build", state: "success" },
            { name: "lint", state: "pending" },
        ]);
        expect(requests.map((request) => request.path)).toEqual([
            "/2.0/repositories/ws/app/pullrequests/5",
            "/2.0/repositories/ws/app/commit/abc123/statuses?pagelen=100",
            "/2.0/repositories/ws/app/commit/abc123/statuses?pagelen=100&page=2",
        ]);
        expect(requests.every((request) => request.auth === BASIC)).toBe(true);
    });

    test("status carries the description as body: present, empty, or missing", async () => {
        useStub();
        const client = new BitbucketClient("ws/app");
        expect((await client.status({ id: "5" })).body).toBe("Adds a.\n\n- keeps b");
        expect((await client.status({ id: "7" })).body).toBe("");
        expect((await client.status({ id: "6" })).body).toBe("");
    });

    test("status by branch queries open PRs from that branch, then reads that PR whole", async () => {
        useStub();
        const status = await new BitbucketClient("ws/app").status({ branch: "feature" });
        expect(status.id).toBe("5");
        expect(status.body).toBe("Adds a.\n\n- keeps b");
        const query = new URL(`http://x${requests[0]?.path}`).searchParams.get("q");
        expect(query).toBe('source.branch.name="feature" AND state="OPEN"');
        expect(requests[1]?.path).toBe("/2.0/repositories/ws/app/pullrequests/5");
    });

    test("finds the open pull request from a head branch, or none", async () => {
        useStub();
        const client = new BitbucketClient("ws/app");
        expect(await client.openFrom("feature")).toMatchObject({ id: "5", source: "feature" });
        expect(await client.openFrom("other")).toBeNull();
        const query = new URL(`http://x${requests[1]?.path}`).searchParams.get("q");
        expect(query).toBe('source.branch.name="other" AND state="OPEN"');
    });

    test("updates a pull request's title, description and destination in place", async () => {
        useStub();
        const url = await new BitbucketClient("ws/app").update("5", {
            title: "New",
            body: "New body.",
            head: "feature",
            base: "main",
            draft: false,
        });
        expect(url).toBe("https://bitbucket.org/ws/app/pull-requests/5");
        expect(requests).toEqual([
            {
                method: "PUT",
                path: "/2.0/repositories/ws/app/pullrequests/5",
                auth: BASIC,
                body: { title: "New", description: "New body.", destination: { branch: { name: "main" } } },
            },
        ]);
    });

    test("lists open pull requests", async () => {
        useStub();
        const prs = await new BitbucketClient("ws/app").list();
        expect(prs.map((entry) => [entry.id, entry.source, entry.url, entry.author])).toEqual([
            [
                "5",
                "feature",
                "https://bitbucket.org/ws/app/pull-requests/5",
                { name: "Example User", login: "example-bot" },
            ],
            ["6", "fix", "https://bitbucket.org/ws/app/pull-requests/6", null],
        ]);
        expect(requests[0]?.path).toBe("/2.0/repositories/ws/app/pullrequests?state=OPEN&pagelen=50");
    });

    test("API errors carry the HTTP status and message", async () => {
        useStub();
        const failure = await new BitbucketClient("ws/app").status({ id: "404" }).then(
            () => undefined,
            (error: unknown) => error,
        );
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).toContain("HTTP 404 Not found");
    });

    test("a 401 names what to set and never prints the token", async () => {
        useStub();
        const marker = "fixture-401-marker";
        process.env.BITBUCKET_API_TOKEN = marker;
        const failure = await new BitbucketClient("ws/app").status({ id: "401" }).then(
            () => undefined,
            (error: unknown) => error,
        );
        expect(String(failure)).toContain("HTTP 401");
        expect(String(failure)).toContain("rejected the credentials from environment (email bob@example.com)");
        expect(String(failure)).toContain("BITBUCKET_EMAIL (the Atlassian account email)");
        expect(String(failure)).not.toContain(marker);
        expect(String(failure)).not.toContain(Buffer.from(`bob@example.com:${marker}`).toString("base64"));
    });

    test("missing credentials fail with the setup hint", () => {
        expect(() => new BitbucketClient("ws/app", null)).toThrow("BITBUCKET_EMAIL (the Atlassian account email)");
    });

    test("BITBUCKET_USERNAME is never the basic-auth user; the hint says so", () => {
        isolate();
        process.env.BITBUCKET_USERNAME = "bob";
        process.env.BITBUCKET_API_TOKEN = "tok";
        expect(bitbucketCredentials()).toBeNull();
        expect(() => new BitbucketClient("ws/app")).toThrow(
            "BITBUCKET_USERNAME is not used, API tokens authenticate with the account email",
        );
    });

    test("credentials come from env first, then the repo-root .env", () => {
        const root = tempDir("bb");
        writeFileSync(
            join(root, ".env"),
            '# comment\nexport BITBUCKET_EMAIL="dot@example.com"\nBITBUCKET_API_TOKEN=dottok # trailing\n',
        );
        process.env.TOLI_ROOT = root;
        delete process.env.BITBUCKET_EMAIL;
        delete process.env.BITBUCKET_API_TOKEN;
        expect(bitbucketCredentials()).toEqual({ email: "dot@example.com", token: "dottok", source: ".env" });
        process.env.BITBUCKET_EMAIL = "env@example.com";
        process.env.BITBUCKET_API_TOKEN = "envtok";
        expect(bitbucketCredentials()).toEqual({ email: "env@example.com", token: "envtok", source: "environment" });
    });

    test("the email and the token may come from different places", () => {
        isolate();
        writeFileSync(join(process.env.TOLI_ROOT as string, ".env"), "BITBUCKET_API_TOKEN=dottok\n");
        process.env.BITBUCKET_EMAIL = "env@example.com";
        expect(bitbucketCredentials()).toEqual({
            email: "env@example.com",
            token: "dottok",
            source: "environment and .env",
        });
    });

    test("the git credential helper's token pairs with BITBUCKET_EMAIL, not the git username", async () => {
        isolate("username=bob", "password=helpertok");
        expect(bitbucketCredentials()).toBeNull();
        process.env.BITBUCKET_EMAIL = "bob@example.com";
        const source = "git credential helper (bitbucket.org)";
        expect(bitbucketCredentials()).toEqual({ email: "bob@example.com", token: "helpertok", source });
        process.env.TOLI_BITBUCKET_API = api;
        await new BitbucketClient("ws/app").list();
        expect(requests[0]?.auth).toBe(`Basic ${Buffer.from("bob@example.com:helpertok").toString("base64")}`);
    });

    test("a git credential helper login whose username is the email needs no BITBUCKET_EMAIL", () => {
        isolate("username=bob@example.com", "password=helpertok");
        const source = "git credential helper (bitbucket.org)";
        expect(bitbucketCredentials()).toEqual({ email: "bob@example.com", token: "helpertok", source });
    });

    test("parseDotenv handles quotes and comments", () => {
        expect(parseDotenv("A=1\n#B=2\nC='x y'\nexport D=\"q\"\nE=v # c\n")).toEqual({
            A: "1",
            C: "x y",
            D: "q",
            E: "v",
        });
    });
});
