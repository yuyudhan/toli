// A sandboxed project with stub forge CLIs (gh, glab, ssh -G), shared by tests/forge.test.ts and tests/pr.test.ts.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox, withProject } from "./helpers.ts";

const GLAB_CONFIG = `git_protocol: ssh
host: gitlab.com
hosts:
    gitlab.com:
        api_protocol: https
        token: not-a-real-token
    gitlab.corp.example:
        api_protocol: https
        ssh_host: gitlab-ssh.corp.example
        token: not-a-real-token
    code.example.net:
        ssh_host: code-ssh.example.net
`;

export type ForgeBox = { box: Sandbox; dir: string; log: string; env: Record<string, string> };

/**
 * A registered project "app" whose origin URL is `url` (rewritten to a local bare repo via insteadOf), with stub
 * `ssh -G` (alias gh-alias -> github.com), stub gh/glab logging their argv, and an isolated glab config. "app" has a
 * standing push grant, so `bin/toli push app` needs no `--word`. `gh api` / `glab api` run the executable
 * `<root>/gh-api` / `<root>/glab-api` a test writes (else answer HTTP 404), and `gh pr create` fails with the content
 * of `<root>/gh-create-err` when that file exists.
 */
export function forgeBox(url: string): ForgeBox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const dir = withProject(box, "app");
    box.ok(["project", "set", "app", "--standing-push", "yes"]);
    pointOrigin({ box, dir }, url);
    const glabDir = join(box.root, ".glab");
    mkdirSync(glabDir);
    writeFileSync(join(glabDir, "config.yml"), GLAB_CONFIG);
    const log = join(box.root, "stub.log");
    box.stub(
        "ssh",
        'if [ "$1" = "-G" ]; then case "$2" in gh-alias) echo "hostname github.com";; *) echo "hostname $2";; esac; exit 0; fi; exit 1',
    );
    const logArgs = `{ printf '%s\\n' "$(basename "$0")" "$@"; echo "GITLAB_HOST=$GITLAB_HOST"; echo ---; } >> "${log}"`;
    box.stub(
        "gh",
        `${logArgs}
case "$1 $2" in
    "auth status") exit 0;;
    "pr create")
        if [ -f "${join(box.root, "gh-create-err")}" ]; then cat "${join(box.root, "gh-create-err")}" >&2; exit 1; fi
        head=""; prev=""
        for a in "$@"; do if [ "$prev" = "--head" ]; then head="$a"; fi; prev="$a"; done
        rm -f "${join(box.root, "gh-open.json")}"
        printf '%s' "$head" > "${join(box.root, "gh-created-head")}"
        if [ -f "${join(box.root, "gh-create-out")}" ]; then cat "${join(box.root, "gh-create-out")}"; else echo "https://github.com/acme/app/pull/12"; fi;;
    "pr view") cat "${join(box.root, "gh-view.json")}";;
    "pr list") case " $* " in
        *" --head "*)
            if [ -f "${join(box.root, "gh-open.json")}" ]; then cat "${join(box.root, "gh-open.json")}"
            elif [ -f "${join(box.root, "gh-created-head")}" ]; then
                if [ -f "${join(box.root, "gh-after-create.json")}" ]; then cat "${join(box.root, "gh-after-create.json")}"
                else printf '[{"number":12,"title":"T","state":"OPEN","isDraft":false,"headRefName":"%s","baseRefName":"main","url":"https://github.com/acme/app/pull/12"}]' "$(cat "${join(box.root, "gh-created-head")}")"; fi
            else echo '[]'; fi;;
        *) echo '[{"number":12,"title":"T","state":"OPEN","isDraft":false,"headRefName":"feature","baseRefName":"main","url":"https://github.com/acme/app/pull/12"}]';;
    esac;;
    "pr edit") echo "https://github.com/acme/app/pull/12";;
    "api "*)
        if [ -x "${join(box.root, "gh-api")}" ]; then exec "${join(box.root, "gh-api")}" "$@"; fi
        echo "gh: Not Found (HTTP 404)" >&2; exit 1;;
esac`,
    );
    box.stub(
        "glab",
        `${logArgs}
case "$1 $2" in
    "auth status") exit 0;;
    "mr create")
        head=""; repo=""; prev=""
        for a in "$@"; do
            if [ "$prev" = "--source-branch" ]; then head="$a"; fi
            if [ "$prev" = "-R" ]; then repo="$a"; fi
            prev="$a"
        done
        rm -f "${join(box.root, "glab-open.json")}"
        printf '%s' "$head" > "${join(box.root, "glab-created-head")}"
        printf '%s' "$repo" > "${join(box.root, "glab-created-repo")}"
        printf 'Creating merge request for feature into main\\nhttps://%s/%s/-/merge_requests/7\\n' "$GITLAB_HOST" "$repo";;
    "mr view") cat "${join(box.root, "glab-view.json")}";;
    "mr list")
        if [ -f "${join(box.root, "glab-open.json")}" ]; then cat "${join(box.root, "glab-open.json")}"
        elif [ -f "${join(box.root, "glab-created-head")}" ]; then
            printf '[{"iid":7,"title":"T","state":"opened","draft":false,"source_branch":"%s","target_branch":"main","web_url":"https://%s/%s/-/merge_requests/7"}]' "$(cat "${join(box.root, "glab-created-head")}")" "$GITLAB_HOST" "$(cat "${join(box.root, "glab-created-repo")}")"
        else echo '[]'; fi;;
    "mr update") printf 'Updated merge request\\nhttps://gitlab.corp.example/team/sub/app/-/merge_requests/7\\n';;
    "api "*)
        if [ -x "${join(box.root, "glab-api")}" ]; then exec "${join(box.root, "glab-api")}" "$@"; fi
        echo "glab: 404 Not Found (HTTP 404)" >&2; exit 1;;
esac`,
    );
    const env = { GLAB_CONFIG_DIR: glabDir, BITBUCKET_EMAIL: "", BITBUCKET_API_TOKEN: "", GIT_LOG: "" };
    return { box, dir, log, env };
}

/**
 * Point the project's origin at `url`, still served by the local bare repo. Each forgeBox costs several CLI and git
 * processes, so a test that checks several remotes repoints one box: building one per remote pushed those tests past
 * the 5s test timeout whenever the machine was busy.
 */
export function pointOrigin(fb: Pick<ForgeBox, "box" | "dir">, url: string): void {
    fb.box.git(fb.dir, ["remote", "set-url", "origin", url]);
    fb.box.git(fb.dir, ["config", `url.${join(fb.box.root, ".origin", "app.git")}.insteadOf`, url]);
}

/**
 * Check out branch `feature` with one commit main lacks and push it, so `pr create` has something to merge (it refuses
 * an empty pull request).
 */
export function pushFeature(fb: ForgeBox): void {
    fb.box.git(fb.dir, ["switch", "-c", "feature"]);
    writeFileSync(join(fb.dir, "feature.txt"), "feature\n");
    fb.box.ok(["commit", "app", "-m", "add feature", "--", "feature.txt"]);
    fb.box.ok(["push", "app"], { env: fb.env });
}

/** Each logged stub invocation as its argv lines (program first, GITLAB_HOST last). */
export function invocations(log: string): string[][] {
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
        .split("---\n")
        .filter((chunk) => chunk !== "")
        .map((chunk) => chunk.trimEnd().split("\n"));
}
