// What a run's output says about a broken login: omp's `No API key found for <provider>`, a provider's
// authentication_error or 401, a tool's "sign-in expired" or "not logged in", and the command that fixes it. Jobs record
// such a run as `failed: auth` (src/jobs/jobs.ts), jawan runs as failed (src/jawans/supervise.ts), and the lead pauses
// its turns on one (src/jobs/limit-pause.ts noteAuth). Same tail/head reading as src/harness/limit-output.ts.

/** A login that failed: the output line saying so, and what the user runs to fix it. */
export type AuthFailure = { line: string; fix: string };

const AUTH_PATTERNS: readonly RegExp[] = [
    /\bno api key\b/i,
    /\bauthentication_error\b/i,
    /\b(?:api[ _-]?key|token|credentials?|log-?in|sign-?in)\b[^.\n]{0,40}\b(?:has expired|expired|revoked|rejected)\b/i,
    /\b(?:expired|revoked|invalid|missing)\b[^.\n]{0,20}\b(?:api[ _-]?key|token|credentials?|log-?in|sign-?in)\b/i,
    /\b(?:not|no longer) (?:signed|logged) in\b/i,
    /\bsigned out\b/i,
    /\b401\b[^\n]{0,40}\bunauthori[sz]ed\b/i,
    /\bunauthori[sz]ed\b[^\n]{0,40}\b401\b/i,
];

/** Lines of a failed attempt's output tail searched for an auth error; a report earlier in the log never counts. */
const AUTH_TAIL_LINES = 15;
/** Lines a clean exit's message opens with that count: a report states a broken login first, as its result. */
const CLEAN_EXIT_HEAD_LINES = 3;
/** Lines after the auth error searched for its fix (omp prints `Use /login, ...` on the next line). */
const FIX_LINES = 3;

/** A backticked command that logs in: `tracker login`, `gh auth login`. */
const QUOTED_FIX = /`([^`\n]*\b(?:login|auth)\b[^`\n]*)`/i;
/** omp's or a harness's in-app login: `/login`, `/login kiro`. */
const SLASH_LOGIN = /(?:^|\s)(\/login(?:\s+[a-z][\w-]*(?<!again))?)\b/i;
/** A bare CLI login the error tells the user to run: `run tracker login`, `use gh auth login`. */
const BARE_FIX = /\b(?:run|use|try|via)\s+([a-z][\w-]*(?:\s+auth)?\s+login(?:\s+--?[\w-]+(?:[ =][\w-]+)?)*)/i;
/** omp's missing key: `No API key found for anthropic`, `No API key for anthropic/claude-x`; the group is the provider. */
const MISSING_KEY = /\bno api key (?:found )?for "?([\w-]+)/i;
/**
 * omp's startup warning for each unreachable MCP server (`Warning: MCP server "x" failed to connect: HTTP 401`), printed
 * whether or not the run uses that server: never the run's own broken login.
 */
const MCP_WARNING = /^Warning: MCP server\b/;

function lines(output: string): string[] {
    return output
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !MCP_WARNING.test(line));
}

/** What fixes the login `window` (the error line and the lines after it) failed on. */
function fixFor(window: string): string {
    const quoted = QUOTED_FIX.exec(window)?.[1];
    if (quoted !== undefined) return `run \`${quoted.trim()}\``;
    const bare = BARE_FIX.exec(window)?.[1];
    if (bare !== undefined) return `run \`${bare.trim()}\``;
    const provider = MISSING_KEY.exec(window)?.[1];
    if (provider !== undefined)
        return `set the ${provider} API key in the login shell profile, or open \`omp\` and run \`/login\``;
    const slash = SLASH_LOGIN.exec(window)?.[1];
    if (slash !== undefined) return `open \`omp\` and run \`${slash.trim()}\``;
    return "sign in again to the service the error names";
}

/**
 * The broken login a finished attempt stopped on, or null: a failed exit whose output tail names one, or a clean exit
 * whose output opens with one (a job's or jawan's final message stating it as its result).
 */
export function authFailure(output: string, exitCode: number | null): AuthFailure | null {
    const all = lines(output);
    const searched = exitCode === 0 ? all.slice(0, CLEAN_EXIT_HEAD_LINES) : all.slice(-AUTH_TAIL_LINES);
    const offset = exitCode === 0 ? 0 : all.length - searched.length;
    const index = searched.findIndex((line) => AUTH_PATTERNS.some((pattern) => pattern.test(line)));
    if (index === -1) return null;
    const at = offset + index;
    const line = all[at] ?? "";
    return { line, fix: fixFor(all.slice(at, at + 1 + FIX_LINES).join("\n")) };
}
