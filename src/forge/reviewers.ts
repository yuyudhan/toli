// `bin/toli pr create --reviewer <name|email|id>`: each `--reviewer` becomes the id the forge's pull request API takes
// (a GitHub login, a GitLab username, a Bitbucket account id or uuid), looked up here before anything is opened or
// edited; the clients (src/forge/cli.ts, src/forge/bitbucket.ts) then send those ids.
import { run, ToliError } from "../core/util.ts";

/** A reviewer as `--reviewer` named it, and the forge's id for that account. */
export type Reviewer = { asked: string; id: string };

/** A reviewer that did not resolve, and why. */
type Unresolved = { asked: string; problem: string };

/** One forge account: its id and every string that names it (login, display name, email, ...). */
type Candidate = { id: string; names: readonly unknown[] };

/** `value[keys[0]][keys[1]]...`, undefined where a step is not an object. */
function at(value: unknown, ...keys: string[]): unknown {
    let current = value;
    for (const key of keys) {
        if (current === null || typeof current !== "object") return undefined;
        current = Reflect.get(current, key);
    }
    return current;
}

/** `value` when it is an array, else none. */
function list(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

/** The accounts in `users` whose `idKey` is a string, each named by that id and the fields `nameKeys` hold. */
function candidates(users: unknown[], idKey: string, nameKeys: readonly string[], extra: readonly string[] = []) {
    return users.flatMap((user): Candidate[] => {
        const id = at(user, idKey);
        return typeof id === "string" ? [{ id, names: [id, ...nameKeys.map((key) => at(user, key)), ...extra] }] : [];
    });
}

/**
 * The one account among `found` that `asked` names exactly, ignoring case; `none` is the problem when no account
 * matches, and several accounts are named by id so the caller can pass one.
 */
function pick(asked: string, found: readonly Candidate[], none: string): Reviewer | Unresolved {
    const want = asked.toLowerCase();
    const ids = new Set<string>();
    for (const candidate of found)
        if (candidate.names.some((name) => typeof name === "string" && name.toLowerCase() === want))
            ids.add(candidate.id);
    const [only, ...more] = ids;
    if (only === undefined) return { asked, problem: none };
    if (more.length === 0) return { asked, id: only };
    return { asked, problem: `matches several accounts (${[...ids].join(", ")}); pass one of those ids` };
}

/** `results` once every one resolved, each account once (first asked wins); else a refusal naming every one that did not. */
function requireResolved(forge: string, results: readonly (Reviewer | Unresolved)[]): Reviewer[] {
    const problems: Unresolved[] = [];
    const reviewers = new Map<string, Reviewer>();
    for (const result of results) {
        if ("problem" in result) problems.push(result);
        else if (!reviewers.has(result.id)) reviewers.set(result.id, result);
    }
    if (problems.length > 0)
        throw new ToliError(
            `refusing: ${problems.length === 1 ? "a reviewer does" : "reviewers do"} not resolve on ${forge}, so nothing ` +
                `was opened or edited: ${problems.map((entry) => `"${entry.asked}" ${entry.problem}`).join("; ")}`,
        );
    return [...reviewers.values()];
}

/** `<cli> api ...`: the parsed JSON answer, or null when the forge answers HTTP 404 (no such user). */
function apiJson(cmd: string[], cwd: string, env: Record<string, string> = {}): unknown {
    const result = run(cmd, { cwd, env, timeoutMs: 120_000 });
    if (result.code === 127) throw new ToliError(`${cmd[0]} not found on PATH`);
    if (result.code !== 0) {
        const detail = (result.stderr || result.stdout).trim();
        if (detail.includes("HTTP 404")) return null;
        throw new ToliError(`${cmd[0]} api failed (exit ${result.code})${detail ? `: ${detail}` : ""}`);
    }
    try {
        return JSON.parse(result.stdout);
    } catch {
        throw new ToliError(`unparseable JSON from ${cmd[0]} api: ${result.stdout.trim().slice(0, 200)}`);
    }
}

/** A GitHub login: letters, digits and hyphens, at most 39 characters. */
const GITHUB_LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;

const ASSIGNABLE_USERS =
    "query($owner:String!,$name:String!,$q:String!){repository(owner:$owner,name:$name){" +
    "assignableUsers(query:$q,first:50){nodes{login name}}}}";

/**
 * GitHub logins for `asked` in `repo` (`[HOST/]OWNER/REPO`), through `gh api`: an `org/team` as given (gh requests the
 * team); an email by the user search on public emails; a login when that user exists; else a login or display name
 * among the users who can be assigned in the repository.
 */
export function githubReviewers(repo: string, cwd: string, asked: readonly string[]): Reviewer[] {
    const parts = repo.split("/");
    const host = parts.length === 3 ? (parts[0] as string) : "github.com";
    const [owner, name] = parts.slice(-2) as [string, string];
    const api = (args: string[]): unknown => apiJson(["gh", "api", "--hostname", host, ...args], cwd);
    const one = (value: string): Reviewer | Unresolved => {
        if (value.includes("/")) return { asked: value, id: value };
        if (value.includes("@")) {
            const items = list(at(api(["-X", "GET", "search/users", "-f", `q=${value} in:email`]), "items"));
            const found = candidates(items, "login", [], [value]);
            return pick(value, found, "matches no GitHub user's public email; pass the login");
        }
        if (GITHUB_LOGIN.test(value)) {
            const login = at(api([`users/${value}`]), "login");
            if (typeof login === "string") return { asked: value, id: login };
        }
        const query = ["graphql", "-f", `query=${ASSIGNABLE_USERS}`, "-f", `owner=${owner}`, "-f", `name=${name}`];
        const nodes = list(at(api([...query, "-f", `q=${value}`]), "data", "repository", "assignableUsers", "nodes"));
        const none = `matches no GitHub login, nor the login or name of a user who can be assigned in ${owner}/${name}`;
        return pick(value, candidates(nodes, "login", ["name"]), none);
    };
    return requireResolved("GitHub", asked.map(one));
}

/** GitLab usernames for `asked` on `host`, through `glab api`: a numeric user id by its user, else the user search. */
export function gitlabReviewers(host: string, cwd: string, asked: readonly string[]): Reviewer[] {
    const api = (endpoint: string): unknown =>
        apiJson(["glab", "api", "--hostname", host, endpoint], cwd, { GITLAB_HOST: host });
    const one = (value: string): Reviewer | Unresolved => {
        if (/^\d+$/.test(value)) {
            const username = at(api(`users/${value}`), "username");
            return typeof username === "string"
                ? { asked: value, id: username }
                : { asked: value, problem: `matches no GitLab user id on ${host}` };
        }
        const users = list(api(`users?search=${encodeURIComponent(value)}&per_page=100`));
        const found = candidates(users, "username", ["name", "public_email", "email"]);
        return pick(value, found, `matches no GitLab username, name or public email on ${host}`);
    };
    return requireResolved("GitLab", asked.map(one));
}

const MEMBER_NAMES = ["display_name", "nickname", "account_id", "uuid"] as const;

/** A Bitbucket member's user as a candidate: its account id (else uuid), also named by its uuid without braces. */
function memberCandidates(users: unknown[], extra: readonly string[]): Candidate[] {
    return users.flatMap((user): Candidate[] => {
        const id = at(user, "account_id") ?? at(user, "uuid");
        if (typeof id !== "string") return [];
        const uuid = at(user, "uuid");
        const bare = typeof uuid === "string" ? uuid.replace(/^\{|\}$/g, "") : undefined;
        return [{ id, names: [...MEMBER_NAMES.map((key) => at(user, key)), bare, ...extra] }];
    });
}

/**
 * Bitbucket account ids (or `{uuid}`s) for `asked` among the members at `membersUrl` (the workspace's members
 * endpoint), fetched through `get`: an email through the endpoint's email filter, which Bitbucket answers only for a
 * workspace admin's token; anything else by display name, nickname, account id or uuid, the members listed once.
 */
export async function bitbucketReviewers(
    membersUrl: string,
    get: (url: string) => Promise<unknown>,
    asked: readonly string[],
): Promise<Reviewer[]> {
    const users = async (url: string): Promise<unknown[]> => {
        const found: unknown[] = [];
        for (let next: unknown = url; typeof next === "string"; ) {
            const page = await get(next);
            found.push(...list(at(page, "values")).map((member) => at(member, "user")));
            next = at(page, "next");
        }
        return found;
    };
    let members: unknown[] | undefined;
    const results: (Reviewer | Unresolved)[] = [];
    for (const value of asked) {
        if (value.includes("@")) {
            const query = encodeURIComponent(`user.email="${value.replace(/"/g, '\\"')}"`);
            let matched: unknown[];
            try {
                matched = await users(`${membersUrl}?q=${query}`);
            } catch (error) {
                if (!(error instanceof ToliError)) throw error;
                results.push({ asked: value, problem: `could not be looked up by email: ${error.message}` });
                continue;
            }
            const none =
                "matches no workspace member's email (Bitbucket matches emails only for a workspace admin's token); " +
                "pass the display name, nickname or account id";
            results.push(pick(value, memberCandidates(matched, [value]), none));
            continue;
        }
        members ??= await users(`${membersUrl}?pagelen=100`);
        const none = "matches no workspace member by display name, nickname, account id or uuid";
        results.push(pick(value, memberCandidates(members, []), none));
    }
    return requireResolved("Bitbucket", results);
}

/**
 * Run a forge call that carried `reviewers`; when the forge refuses it, its message gets the reviewers asked and what
 * each resolved to, so a refused reviewer is recognisable whichever id the forge's message used.
 */
export async function namingReviewers<T>(reviewers: readonly Reviewer[], call: () => Promise<T>): Promise<T> {
    try {
        return await call();
    } catch (error) {
        if (reviewers.length === 0 || !(error instanceof ToliError)) throw error;
        const named = reviewers.map((reviewer) => `"${reviewer.asked}" -> ${reviewer.id}`).join(", ");
        throw new ToliError(`${error.message}; the request asked for reviewers ${named}`);
    }
}
