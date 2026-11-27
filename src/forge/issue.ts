// `bin/toli issue`: report a toli bug as a GitHub issue on toli's public repository, through `gh`. The title and body
// are redacted first (src/forge/issue-redact.ts); without a working `gh` the report becomes a local `toli` task
// instead (docs/reporting-bugs.md).
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Args } from "../core/args.ts";
import { out, run, ToliError } from "../core/util.ts";
import { BUILTIN_PROJECT } from "../projects/builtin.ts";
import { addTask } from "../records/task-add.ts";
import { TOLI_GITHUB_REPO, TOLI_REPO_URL } from "../release/release.ts";
import { lastUrl } from "./cli.ts";
import { forgeReadiness } from "./forge.ts";
import { localRedactContext } from "./issue-names.ts";
import { hasSubstance, redact } from "./issue-redact.ts";

/** The repository every issue goes to, host included: no `GH_HOST` or `GH_REPO` in the environment redirects it. */
const ISSUE_REPO = `github.com/${TOLI_GITHUB_REPO}`;

/**
 * `gh issue create` on toli's repository. The title is one argv word and the body a private temporary file (a 0700
 * folder, a 0600 file), never a shell string or a command line; the folder is removed whatever happens. Returns the new
 * issue's URL.
 */
function createIssue(title: string, body: string): string {
    const dir = mkdtempSync(join(tmpdir(), "toli-issue-"));
    try {
        const bodyFile = join(dir, "body.md");
        writeFileSync(bodyFile, body, { mode: 0o600 });
        const result = run(["gh", "issue", "create", "--repo", ISSUE_REPO, "--title", title, "--body-file", bodyFile], {
            timeoutMs: 120_000,
            env: { GH_PROMPT_DISABLED: "1" },
        });
        if (result.code !== 0) {
            const detail = (result.stderr || result.stdout).trim();
            throw new ToliError(`gh issue create failed (exit ${result.code})${detail ? `: ${detail}` : ""}`);
        }
        return lastUrl(result.stdout);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

/** The report's body: `--body`, or the content of `--body-file`; exactly one of them is required. */
function readBody(args: Args): string {
    const text = args.str("body");
    const file = args.str("body-file");
    if ((text === undefined) === (file === undefined))
        throw new ToliError("issue needs exactly one of --body <text> or --body-file <file>");
    if (text !== undefined) return text;
    const path = resolve(process.cwd(), file as string);
    if (!existsSync(path)) throw new ToliError(`--body-file ${file} does not exist`);
    try {
        return readFileSync(path, "utf8");
    } catch (error) {
        throw new ToliError(
            `cannot read --body-file ${file}: ${error instanceof Error ? error.message : String(error)}`,
        );
    }
}

/** `n item(s)` for the redaction summary. */
const items = (count: number): string => `${count} item${count === 1 ? "" : "s"}`;

/**
 * `issue "<title>" (--body <text> | --body-file <file>) [--dry-run]`: redact the title and body, then file them as an
 * issue on toli's repository with `gh` and print its URL; without a working `gh`, record them as a task on the built-in
 * `toli` project and say so. `--dry-run` prints the redacted text and files nothing. Refused, with nothing filed, when
 * redaction leaves nothing useful. Resolves to the exit code.
 */
export function issueCommand(argv: string[]): number {
    const args = new Args(argv, { values: ["body", "body-file"], booleans: ["dry-run"] });
    args.maxPositional(1);
    const rawTitle = args.pos(0, "title");
    const rawBody = readBody(args);
    const context = localRedactContext();
    const title = redact(rawTitle, context);
    const body = redact(rawBody, context);
    const titleText = title.text.replace(/\s+/g, " ").trim();
    const bodyText = body.text.trim();
    for (const [what, text] of [
        ["title", titleText],
        ["body", bodyText],
    ] as const)
        if (!hasSubstance(text))
            throw new ToliError(
                `nothing useful is left of the ${what} after redaction, so nothing was filed: say what went wrong in words`,
            );
    const summary = `redacted ${items(title.count + body.count)} (secrets, URLs, emails, paths, addresses, hosts, names)`;
    if (args.bool("dry-run")) {
        out("dry run: nothing was filed");
        out(summary);
        out(`title: ${titleText}`);
        out("");
        out(bodyText);
        return 0;
    }
    if (title.count + body.count > 0) out(summary);
    const gh = forgeReadiness("github", "github.com");
    if (!gh.ready) {
        const id = addTask({ project: BUILTIN_PROJECT, title: titleText, note: bodyText });
        out(
            `${gh.detail}: filed locally as ${id} (project ${BUILTIN_PROJECT}) instead of a GitHub issue; report it at ${TOLI_REPO_URL}/issues once gh works`,
        );
        return 0;
    }
    out(createIssue(titleText, bodyText));
    return 0;
}
