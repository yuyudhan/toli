import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths.ts";
import { run, ToliError } from "../core/util.ts";
import {
    ciSummary,
    type ForgeClient,
    type MergeMethod,
    type PrCreate,
    type PrRef,
    type PrStatus,
    type PrSummary,
    prAuthor,
} from "./cli.ts";
import { bitbucketReviewers, type Reviewer } from "./reviewers.ts";

const DEFAULT_API = "https://api.bitbucket.org/2.0";

/** Where a credential came from; the secret itself is never printed. `email` is the basic-auth user. */
export type BitbucketCredentials = { email: string; token: string; source: string };

/** `KEY=value` pairs from a dotenv file (`export ` prefixes, quotes and `#` comment lines handled). */
export function parseDotenv(text: string): Record<string, string> {
    const values: Record<string, string> = {};
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim().replace(/^export\s+/, "");
        const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
        if (!match || line.startsWith("#")) continue;
        let value = (match[2] as string).trim();
        const quoted = /^(["'])(.*)\1$/.exec(value);
        if (quoted) value = quoted[2] as string;
        else value = value.replace(/\s+#.*$/, "");
        values[match[1] as string] = value;
    }
    return values;
}

function fromPair(email: string | undefined, token: string | undefined, source: string) {
    return email && token ? { email, token, source } : null;
}

/** The repo-root `.env` values, or none when the file is absent. */
function dotenvValues(): Record<string, string> {
    const dotenvPath = join(paths.root(), ".env");
    return existsSync(dotenvPath) ? parseDotenv(readFileSync(dotenvPath, "utf8")) : {};
}

/** `git credential fill` for https://bitbucket.org, never prompting: the helper's fields, or null when none answers. */
function gitCredentialFill(): Record<string, string> | null {
    const result = run(["git", "credential", "fill"], {
        stdin: "protocol=https\nhost=bitbucket.org\n\n",
        timeoutMs: 15_000,
        env: { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" },
    });
    if (result.code !== 0) return null;
    return Object.fromEntries(
        result.stdout
            .split("\n")
            .map((line) => line.split("="))
            .filter((parts) => parts.length >= 2)
            .map(([key, ...rest]) => [key, rest.join("=")]),
    );
}

/**
 * The git credential helper's bitbucket.org login. Git logs in with the Bitbucket username, which the REST API
 * rejects for API tokens, so the stored username is used only when it is an email; otherwise `email`.
 */
function fromGitCredential(email: string | undefined): BitbucketCredentials | null {
    const fields = gitCredentialFill();
    if (!fields) return null;
    const stored = fields.username?.includes("@") ? fields.username : undefined;
    return fromPair(email || stored, fields.password, "git credential helper (bitbucket.org)");
}

/**
 * `BITBUCKET_EMAIL` and `BITBUCKET_API_TOKEN`, each from the environment, else the repo-root `.env`; when either is
 * missing, the git credential helper's bitbucket.org login. Bitbucket API tokens authenticate with the Atlassian
 * account email, never the username.
 */
export function bitbucketCredentials(): BitbucketCredentials | null {
    const dotenv = dotenvValues();
    const envEmail = process.env.BITBUCKET_EMAIL;
    const envToken = process.env.BITBUCKET_API_TOKEN;
    const email = envEmail || dotenv.BITBUCKET_EMAIL;
    const token = envToken || dotenv.BITBUCKET_API_TOKEN;
    if (!email || !token) return fromGitCredential(email);
    const fromEnv = [Boolean(envEmail), Boolean(envToken)];
    const source = fromEnv.every(Boolean) ? "environment" : fromEnv.some(Boolean) ? "environment and .env" : ".env";
    return { email, token, source };
}

/** The git username Bitbucket takes with an API token over HTTPS. */
const API_TOKEN_GIT_USER = "x-bitbucket-api-token-auth";

/** Where the clone's credential helper reads the token, so it never appears in argv, the URL or git config. */
const CLONE_TOKEN_ENV = "TOLI_BITBUCKET_CLONE_TOKEN";

/**
 * Authentication for `git clone <url>`: when `url` is https://bitbucket.org and git's credential helpers hold no
 * bitbucket.org login, the clone uses the API token the Bitbucket client uses (`BITBUCKET_API_TOKEN`, from the
 * environment, else the repo-root `.env`). Git gets it from a credential helper scoped to https://bitbucket.org and
 * set through GIT_CONFIG_COUNT for this one command: the token stays out of argv, the remote URL and the clone's
 * config, and the user's own helpers are cleared for it so none stores the token. Null when git already has a login,
 * no token is set, or the URL is not https bitbucket.org; `source` names where the token came from.
 */
export function bitbucketCloneAuth(url: string): { env: Record<string, string>; source: string } | null {
    if (!/^https:\/\/(?:[^@/]*@)?bitbucket\.org(?::443)?\//i.test(url.trim())) return null;
    const envToken = process.env.BITBUCKET_API_TOKEN;
    const token = envToken || dotenvValues().BITBUCKET_API_TOKEN;
    if (!token || gitCredentialFill()?.password) return null;
    const count = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "", 10);
    const first = Number.isNaN(count) ? 0 : count;
    const helper =
        `!f() { if [ "$1" = get ]; then printf 'username=%s\\npassword=%s\\n' ${API_TOKEN_GIT_USER} ` +
        `"$${CLONE_TOKEN_ENV}"; fi; }; f`;
    const entries: [string, string][] = [
        ["credential.helper", ""],
        ["credential.https://bitbucket.org.helper", helper],
    ];
    const env: Record<string, string> = {
        GIT_CONFIG_COUNT: String(first + entries.length),
        GIT_TERMINAL_PROMPT: "0",
        [CLONE_TOKEN_ENV]: token,
    };
    entries.forEach(([key, value], offset) => {
        env[`GIT_CONFIG_KEY_${first + offset}`] = key;
        env[`GIT_CONFIG_VALUE_${first + offset}`] = value;
    });
    return { env, source: envToken ? "environment" : ".env" };
}

const BITBUCKET_SETUP =
    "set BITBUCKET_EMAIL (the Atlassian account email) and BITBUCKET_API_TOKEN (an Atlassian API token with " +
    "Bitbucket scopes) in the environment or the toli repo's .env";

/** What to set when no credentials resolve; names a leftover BITBUCKET_USERNAME, which Bitbucket rejects. */
export function bitbucketCredentialsHelp(): string {
    const legacy = Boolean(process.env.BITBUCKET_USERNAME || dotenvValues().BITBUCKET_USERNAME);
    return (
        "Bitbucket credentials missing: " +
        (legacy ? "BITBUCKET_USERNAME is not used, API tokens authenticate with the account email; " : "") +
        `${BITBUCKET_SETUP}, or store the token for bitbucket.org in the git credential helper with BITBUCKET_EMAIL set`
    );
}

type Json = Record<string, unknown>;

function field<T>(value: unknown, ...keys: string[]): T | undefined {
    let current = value;
    for (const key of keys) {
        if (current === null || typeof current !== "object") return undefined;
        current = (current as Json)[key];
    }
    return current as T | undefined;
}

const MERGE_STRATEGIES: Record<MergeMethod, string> = {
    merge: "merge_commit",
    squash: "squash",
    rebase: "fast_forward",
};

const CHECK_STATES: Record<string, "success" | "failure" | "pending"> = {
    SUCCESSFUL: "success",
    FAILED: "failure",
    STOPPED: "failure",
    INPROGRESS: "pending",
};

/** Bitbucket's reference to a reviewer: a `{uuid}` by uuid, anything else by account id. */
function reviewerRef(id: string): Json {
    return id.startsWith("{") ? { uuid: id } : { account_id: id };
}

/** Bitbucket Cloud REST 2.0 for one `workspace/repo`. */
export class BitbucketClient implements ForgeClient {
    private readonly base: string;
    private readonly auth: string;
    private readonly rejectedHint: string;

    constructor(
        private readonly repo: string,
        credentials: BitbucketCredentials | null = bitbucketCredentials(),
    ) {
        if (repo.split("/").length !== 2)
            throw new ToliError(`Bitbucket repo path must be workspace/repo, got "${repo}"`);
        if (!credentials) throw new ToliError(bitbucketCredentialsHelp());
        this.base = (process.env.TOLI_BITBUCKET_API ?? DEFAULT_API).replace(/\/+$/, "");
        this.auth = `Basic ${Buffer.from(`${credentials.email}:${credentials.token}`).toString("base64")}`;
        this.rejectedHint =
            `Bitbucket rejected the credentials from ${credentials.source} (email ${credentials.email}): ` +
            `${BITBUCKET_SETUP}; the email must be the account that owns the token`;
    }

    private async request(method: string, path: string, body?: unknown): Promise<Json> {
        const url = path.startsWith("http") ? path : `${this.base}/repositories/${this.repo}${path}`;
        // Pagination links are absolute; never send the credentials anywhere but the API itself.
        if (!url.startsWith(`${this.base}/`))
            throw new ToliError(`refusing Bitbucket request outside ${this.base}: ${url}`);
        const response = await fetch(url, {
            method,
            headers: {
                Authorization: this.auth,
                Accept: "application/json",
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            signal: AbortSignal.timeout(60_000),
        });
        const text = await response.text();
        let parsed: Json = {};
        try {
            parsed = text === "" ? {} : (JSON.parse(text) as Json);
        } catch {
            parsed = { raw: text.slice(0, 300) };
        }
        if (!response.ok) {
            const message = field<string>(parsed, "error", "message") ?? field<string>(parsed, "raw") ?? "";
            // A refused field (a reviewer, say) is named in error.fields: `{ "reviewers": ["<why>"] }`.
            const fields = Object.entries(field<Json>(parsed, "error", "fields") ?? {}).map(
                ([name, why]) => `${name}: ${Array.isArray(why) ? why.join(" ") : String(why)}`,
            );
            const detail = fields.length === 0 ? message : `${message} (${fields.join("; ")})`.trim();
            const hint = response.status === 401 ? `. ${this.rejectedHint}` : "";
            throw new ToliError(
                `Bitbucket ${method} ${url} failed: HTTP ${response.status}${detail ? ` ${detail}` : ""}${hint}`,
            );
        }
        return parsed;
    }

    async resolveReviewers(asked: readonly string[]): Promise<Reviewer[]> {
        const workspace = encodeURIComponent(this.repo.split("/")[0] as string);
        return bitbucketReviewers(
            `${this.base}/workspaces/${workspace}/members`,
            (url) => this.request("GET", url),
            asked,
        );
    }

    private summary(pr: Json): PrSummary {
        return {
            id: String(field<number>(pr, "id")),
            title: field<string>(pr, "title") ?? "",
            state: (field<string>(pr, "state") ?? "").toLowerCase(),
            draft: field<boolean>(pr, "draft") ?? false,
            source: field<string>(pr, "source", "branch", "name") ?? "",
            target: field<string>(pr, "destination", "branch", "name") ?? "",
            url: field<string>(pr, "links", "html", "href") ?? "",
            author: prAuthor(
                field(pr, "author", "display_name"),
                field(pr, "author", "nickname") ?? field(pr, "author", "account_id") ?? field(pr, "author", "uuid"),
            ),
        };
    }

    async create(req: PrCreate): Promise<string> {
        const pr = await this.request("POST", "/pullrequests", {
            title: req.title,
            description: req.body,
            source: { branch: { name: req.head } },
            ...(req.base === undefined ? {} : { destination: { branch: { name: req.base } } }),
            draft: req.draft,
            ...(req.reviewers?.length ? { reviewers: req.reviewers.map((reviewer) => reviewerRef(reviewer.id)) } : {}),
        });
        return this.summary(pr).url;
    }

    /** The raw open pull request whose source branch is `branch`, if any. */
    private async openPr(branch: string): Promise<Json | undefined> {
        const query = encodeURIComponent(`source.branch.name="${branch.replace(/"/g, '\\"')}" AND state="OPEN"`);
        const page = await this.request("GET", `/pullrequests?q=${query}`);
        return field<Json[]>(page, "values")?.[0];
    }

    async openFrom(head: string): Promise<PrSummary | null> {
        const pr = await this.openPr(head);
        return pr === undefined ? null : this.summary(pr);
    }

    /** Bitbucket's PUT replaces the reviewer list, so added reviewers go after the ones the pull request has. */
    async update(id: string, req: PrCreate): Promise<string> {
        const path = `/pullrequests/${encodeURIComponent(id)}`;
        let reviewers: Json[] | undefined;
        if (req.reviewers?.length) {
            const current = await this.request("GET", path);
            const refs = new Map<string, Json>();
            for (const reviewer of field<Json[]>(current, "reviewers") ?? []) {
                const key = field<string>(reviewer, "account_id") ?? field<string>(reviewer, "uuid");
                if (key !== undefined) refs.set(key, reviewerRef(key));
            }
            for (const reviewer of req.reviewers) refs.set(reviewer.id, reviewerRef(reviewer.id));
            reviewers = [...refs.values()];
        }
        const pr = await this.request("PUT", path, {
            title: req.title,
            description: req.body,
            ...(req.base === undefined ? {} : { destination: { branch: { name: req.base } } }),
            ...(reviewers === undefined ? {} : { reviewers }),
        });
        return this.summary(pr).url;
    }

    private async findByBranch(branch: string): Promise<Json> {
        const pr = await this.openPr(branch);
        if (pr === undefined) throw new ToliError(`no open Bitbucket pull request from branch ${branch}`);
        return pr;
    }

    /**
     * By branch, the search finds the pull request and its own GET reads it whole: the description (`summary.raw`, or
     * the older `description`) is not a field a search page's entries are documented to carry.
     */
    async status(ref: PrRef): Promise<PrStatus> {
        const id = ref.id ?? String(field<number>(await this.findByBranch(ref.branch), "id"));
        const pr = await this.request("GET", `/pullrequests/${encodeURIComponent(id)}`);
        const sha = field<string>(pr, "source", "commit", "hash");
        const checks: PrStatus["checks"] = [];
        let next: string | undefined = sha ? `/commit/${sha}/statuses?pagelen=100` : undefined;
        while (next !== undefined) {
            const page = await this.request("GET", next);
            for (const status of field<Json[]>(page, "values") ?? []) {
                const state = field<string>(status, "state") ?? "";
                checks.push({
                    name: field<string>(status, "name") ?? field<string>(status, "key") ?? "",
                    state: CHECK_STATES[state] ?? "pending",
                });
            }
            next = field<string>(page, "next");
        }
        return {
            ...this.summary(pr),
            mergeable: null,
            mergeDetail: "not reported by Bitbucket",
            ci: ciSummary(checks.map((check) => check.state)),
            checks,
            body: field<string>(pr, "summary", "raw") ?? field<string>(pr, "description") ?? "",
        };
    }

    async list(): Promise<PrSummary[]> {
        const prs: PrSummary[] = [];
        let next: string | undefined = "/pullrequests?state=OPEN&pagelen=50";
        while (next !== undefined) {
            const page = await this.request("GET", next);
            prs.push(...(field<Json[]>(page, "values") ?? []).map((pr) => this.summary(pr)));
            next = field<string>(page, "next");
        }
        return prs;
    }

    async merge(id: string, method: MergeMethod | undefined): Promise<string> {
        const pr = await this.request(
            "POST",
            `/pullrequests/${encodeURIComponent(id)}/merge`,
            method === undefined ? {} : { merge_strategy: MERGE_STRATEGIES[method] },
        );
        const summary = this.summary(pr);
        return `merged ${summary.url || `pull request ${id}`} (state ${summary.state || "unknown"})`;
    }
}
