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
 * standing push grant, so `bin/toli push app` needs no `--word`.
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
    "pr create") echo "https://github.com/acme/app/pull/12";;
    "pr view") cat "${join(box.root, "gh-view.json")}";;
    "pr list") case " $* " in
        *" --head "*) cat "${join(box.root, "gh-open.json")}" 2>/dev/null || echo '[]';;
        *) echo '[{"number":12,"title":"T","state":"OPEN","isDraft":false,"headRefName":"feature","baseRefName":"main","url":"https://github.com/acme/app/pull/12"}]';;
    esac;;
    "pr edit") echo "https://github.com/acme/app/pull/12";;
esac`,
    );
    box.stub(
        "glab",
        `${logArgs}
case "$1 $2" in
    "auth status") exit 0;;
    "mr create") printf 'Creating merge request for feature into main\\nhttps://gitlab.corp.example/team/sub/app/-/merge_requests/7\\n';;
    "mr view") cat "${join(box.root, "glab-view.json")}";;
    "mr list") cat "${join(box.root, "glab-open.json")}" 2>/dev/null || echo '[]';;
    "mr update") printf 'Updated merge request\\nhttps://gitlab.corp.example/team/sub/app/-/merge_requests/7\\n';;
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

/** Each logged stub invocation as its argv lines (program first, GITLAB_HOST last). */
export function invocations(log: string): string[][] {
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
        .split("---\n")
        .filter((chunk) => chunk !== "")
        .map((chunk) => chunk.trimEnd().split("\n"));
}
