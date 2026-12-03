// `bin/toli pr create` shows and edits only a pull request that belongs to the project's repository and to the head it
// was asked about: whatever a forge CLI lists or prints is checked against both before toli names, re-titles or
// returns it, so a lookup that matched another repo's number or another branch can never pass for this one.
import { ToliError } from "../core/util.ts";
import type { ForgeClient, PrCreate, PrSummary } from "./cli.ts";
import { namingReviewers } from "./reviewers.ts";

/** The forge host and repository path a pull request must live in (a ForgeTarget's host and repo). */
export type PrRepo = { host: string; repo: string };

function repoName(target: PrRepo): string {
    return `${target.host}/${target.repo}`;
}

/** Whether `url` is a page of `target`'s repository (same host, path under the repository path). */
function inRepo(url: string, target: PrRepo): boolean {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    const host = target.host.toLowerCase();
    if (parsed.hostname.toLowerCase() !== host && parsed.host.toLowerCase() !== host) return false;
    return parsed.pathname.toLowerCase().startsWith(`/${target.repo.toLowerCase()}/`);
}

/**
 * `pr` (found by looking up `head`) when it is a pull request of `target` from exactly `head`; else a refusal naming
 * it. A pull request without a URL (a forge that reports none) is checked by its head alone.
 */
export function requireOwnPr(pr: PrSummary, target: PrRepo, head: string): PrSummary {
    const named = `#${pr.id}${pr.url === "" ? "" : ` ${pr.url}`}`;
    if (pr.url !== "" && !inRepo(pr.url, target))
        throw new ToliError(
            `refusing: the forge returned pull request ${named} for head ${head}, which is not in ${repoName(target)}; ` +
                "it is another repository's, so it is not shown, edited or re-titled",
        );
    if (pr.source !== head)
        throw new ToliError(
            `refusing: the forge returned pull request ${named} for head ${head}, but it has head ${pr.source}; ` +
                "it is another branch's, so it is not shown, edited or re-titled",
        );
    return pr;
}

function sameUrl(left: string, right: string): boolean {
    return left.replace(/\/+$/, "").toLowerCase() === right.replace(/\/+$/, "").toLowerCase();
}

/**
 * Open the pull request through `client` and return its URL, only once it is verified: the URL the forge printed is in
 * `target`'s repository, and an open pull request with exactly that head and URL exists there.
 */
export async function createVerified(client: ForgeClient, target: PrRepo, req: PrCreate): Promise<string> {
    const url = await namingReviewers(req.reviewers ?? [], () => client.create(req));
    if (url === "") throw new ToliError(`refusing: the forge printed no URL for the new pull request from ${req.head}`);
    if (!inRepo(url, target))
        throw new ToliError(
            `refusing: the forge printed ${url} for the new pull request from ${req.head}, which is not in ` +
                `${repoName(target)}; not shown as this repository's`,
        );
    const found = await client.openFrom(req.head);
    if (found === null)
        throw new ToliError(
            `refusing: the forge printed ${url}, but no open pull request with head ${req.head} exists in ${repoName(target)}`,
        );
    requireOwnPr(found, target, req.head);
    if (found.url !== "" && !sameUrl(found.url, url))
        throw new ToliError(
            `refusing: the forge printed ${url}, but the open pull request with head ${req.head} is ${found.url} ` +
                `(#${found.id}); they are not the same pull request`,
        );
    return url;
}

/** Edit the open pull request `open` (already verified by requireOwnPr) and return its URL, checked to be in `target`. */
export async function updateVerified(
    client: ForgeClient,
    target: PrRepo,
    open: PrSummary,
    req: PrCreate,
): Promise<string> {
    const url = (await namingReviewers(req.reviewers ?? [], () => client.update(open.id, req))) || open.url;
    if (url !== "" && !inRepo(url, target))
        throw new ToliError(
            `refusing: the forge answered ${url} for the edit of #${open.id}, which is not in ${repoName(target)}`,
        );
    return url;
}
