import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "./helpers.ts";

const REAL_GIT = Bun.which("git") as string;
const URL = "https://bitbucket.org/ws/app.git";
const TOKEN = "fixture-clone-token";

type CloneBox = { box: Sandbox; log: string; env: Record<string, string> };

/**
 * A sandbox whose `git` passes through to the real git, except `git clone`: it logs what git's own credential lookup
 * returns for the clone URL (with the environment toli gave the clone) and the clone's argv, then clones a local bare
 * repo into the target directory, so no network is touched. `helper` is the global config's credential helper body.
 */
function cloneBox(helper: string): CloneBox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const origin = join(box.root, ".origin", "app.git");
    const seed = join(box.root, ".seed");
    box.git(box.root, ["init", "-q", "-b", "main", seed]);
    writeFileSync(join(seed, "README"), "app\n");
    box.git(seed, ["add", "README"]);
    box.git(seed, ["commit", "-q", "-m", "seed"]);
    box.git(box.root, ["clone", "-q", "--bare", seed, origin]);
    const log = join(box.root, "clone.log");
    box.stub(
        "git",
        `if [ "$1" = clone ]; then
    printf '%s\\n' "argv: $*" >> "${log}"
    printf 'protocol=https\\nhost=bitbucket.org\\npath=ws/app.git\\n\\n' | GIT_TERMINAL_PROMPT=0 "${REAL_GIT}" credential fill >> "${log}" 2>/dev/null || echo "fill: none" >> "${log}"
    exec "${REAL_GIT}" clone -q "${origin}" "$3"
fi
exec "${REAL_GIT}" "$@"`,
    );
    const gitconfig = join(box.root, "gitconfig");
    writeFileSync(gitconfig, `[credential]\n\thelper = "!f() { ${helper} }; f"\n`);
    const env = {
        GIT_CONFIG_GLOBAL: gitconfig,
        BITBUCKET_EMAIL: "bob@example.com",
        BITBUCKET_API_TOKEN: "",
        BITBUCKET_USERNAME: "",
    };
    return { box, log, env };
}

function cloneLog(log: string): string {
    return existsSync(log) ? readFileSync(log, "utf8") : "";
}

describe("project clone over https from bitbucket.org", () => {
    test("with no git credential, the clone authenticates with BITBUCKET_API_TOKEN, kept out of argv and config", () => {
        const cb = cloneBox("true;");
        const result = cb.box.toli(["project", "add", "app", URL], {
            env: { ...cb.env, BITBUCKET_API_TOKEN: TOKEN },
        });
        expect(result.code).toBe(0);
        expect(result.stdout + result.stderr).not.toContain(TOKEN);
        const log = cloneLog(cb.log);
        expect(log).toContain(`argv: clone ${URL} `);
        expect(log).not.toContain(`argv: clone https://x-bitbucket-api-token-auth`);
        expect(log).toContain("username=x-bitbucket-api-token-auth");
        expect(log).toContain(`password=${TOKEN}`);
        const dir = join(cb.box.root, "projects", "app");
        expect(readFileSync(join(dir, ".git", "config"), "utf8")).not.toContain(TOKEN);
    });

    test("the token comes from the toli root's .env too", () => {
        const cb = cloneBox("true;");
        writeFileSync(join(cb.box.root, ".env"), `BITBUCKET_API_TOKEN=${TOKEN}\n`);
        cb.box.ok(["project", "add", "app", URL], { env: cb.env });
        expect(cloneLog(cb.log)).toContain(`password=${TOKEN}`);
    });

    test("a git credential for bitbucket.org wins: the clone runs as before", () => {
        const cb = cloneBox("echo username=bob; echo password=helper-secret;");
        cb.box.ok(["project", "add", "app", URL], { env: { ...cb.env, BITBUCKET_API_TOKEN: TOKEN } });
        const log = cloneLog(cb.log);
        expect(log).toContain("password=helper-secret");
        expect(log).not.toContain(TOKEN);
    });

    test("ssh and other hosts never get the token", () => {
        const cb = cloneBox("true;");
        const env = { ...cb.env, BITBUCKET_API_TOKEN: TOKEN };
        cb.box.ok(["project", "add", "app", "https://github.com/ws/app.git"], { env });
        cb.box.ok(["project", "add", "app2", "git@bitbucket.org:ws/app.git"], { env });
        expect(cloneLog(cb.log)).not.toContain(TOKEN);
    });
});
