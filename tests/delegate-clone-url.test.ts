// `delegate --project <p>` sends the project's registered git URL with no credential in it (src/fleet/clone-url.ts):
// a token in an https URL's userinfo never reaches the peer, nor any of its records.
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withoutCredentials } from "../src/fleet/clone-url.ts";
import { brief, pair, tasks } from "./delegate-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

/** A made-up credential, new each run: it must never leave the delegator, nor show on the receiver. */
const TOKEN = randomUUID();
const SECRET_URL = `https://x-token-auth:${TOKEN}@bitbucket.org/acme/app.git`;
const CLEAN_URL = "https://bitbucket.org/acme/app.git";

/** Point the registered URL of every project of `box` at `url`. */
function registerUrl(box: Sandbox, url: string): void {
    const registry = join(box.root, "data", "projects.json");
    const stored = JSON.parse(readFileSync(registry, "utf8")) as { projects: Array<{ url: string }> };
    for (const entry of stored.projects) entry.url = url;
    writeFileSync(registry, JSON.stringify(stored));
}

/** Every record file of `box` (data/, state/, logs/) that contains `needle`. */
function filesWith(box: Sandbox, needle: string): string[] {
    return ["data", "state", "logs"]
        .map((dir) => join(box.root, dir))
        .filter((dir) => existsSync(dir))
        .flatMap((dir) => readdirSync(dir, { recursive: true, encoding: "utf8" }).map((name) => join(dir, name)))
        .filter((file) => statSync(file).isFile() && readFileSync(file, "utf8").includes(needle));
}

function ensureNotes(box: Sandbox): string[] {
    return tasks(box)
        .flatMap((task) => task.notes ?? [])
        .filter((note) => note.startsWith("projects/app"));
}

describe("delegate --project clone URL", () => {
    test("a URL with userinfo arrives at the peer without it, and no record on either side holds the token", () => {
        const { m1, m2 } = pair();
        withProject(m1, "app");
        registerUrl(m1, SECRET_URL);
        const said = m1.ok(["delegate", "m2", "app work", "--brief", brief(m1), "--project", "app"]);
        expect(said).toContain("delegated to m2/T1");
        expect(said).not.toContain(TOKEN);
        expect(ensureNotes(m2)).toEqual([
            `projects/app is not cloned here: \`bin/toli project ensure app ${CLEAN_URL}\` first`,
        ]);
        expect(filesWith(m2, TOKEN)).toEqual([]);
        // The sender's own registry keeps the URL it was given; nothing it wrote about the delegation holds the token.
        expect(filesWith(m1, TOKEN)).toEqual([join(m1.root, "data", "projects.json")]);
    });

    test("a receiver drops credentials an older sender put in the URL", () => {
        const { m2 } = pair();
        const delegation = JSON.stringify({
            id: "m1-1",
            from: "m1",
            title: "t",
            brief: "b",
            project: "app",
            url: SECRET_URL,
        });
        m2.ok(["delegation", "receive"], { stdin: delegation });
        expect(ensureNotes(m2)).toEqual([
            `projects/app is not cloned here: \`bin/toli project ensure app ${CLEAN_URL}\` first`,
        ]);
        expect(filesWith(m2, TOKEN)).toEqual([]);
    });

    test("ssh and scp-style URLs keep their user; only an http(s) userinfo or another scheme's password goes", () => {
        const unchanged = [
            "ssh://git@bitbucket.org/acme/app.git",
            "ssh://git@host:2222/acme/app.git",
            "git+ssh://git@host/a.git",
            "git@bitbucket.org:acme/app.git",
            "https://bitbucket.org/acme/app.git",
            "https://host:8443/a.git",
            "/srv/git/app.git",
        ];
        for (const url of unchanged) expect(withoutCredentials(url)).toBe(url);
        expect(withoutCredentials(`ssh://git:${TOKEN}@host/a.git`)).toBe("ssh://git@host/a.git");
        expect(withoutCredentials("http://user@host/a.git")).toBe("http://host/a.git");
        expect(withoutCredentials(`HTTPS://oauth2:${TOKEN}@host:8443/a.git`)).toBe("HTTPS://host:8443/a.git");
        expect(withoutCredentials(`https://${TOKEN}@host/a.git`)).toBe("https://host/a.git");
        expect(withoutCredentials(`https://u:a/${TOKEN}@host/a.git`)).toBe("https://host/a.git");
        expect(withoutCredentials(`https://u:a@${TOKEN}@host/a.git`)).toBe("https://host/a.git");
        expect(withoutCredentials(`ssh://git:a/${TOKEN}@host/a.git`)).toBe("ssh://git@host/a.git");
        expect(withoutCredentials(`https://u:${TOKEN}@ho st[/a.git`)).toBe("https://ho st[/a.git");
        expect(withoutCredentials(`ssh://git:${TOKEN}@[bad/a.git`)).toBe("ssh://git@[bad/a.git");
        expect(withoutCredentials(`https:/u:${TOKEN}@host/a.git`)).toBe("https:/host/a.git");
        expect(withoutCredentials(`u:${TOKEN}@host/a.git`)).toBe("host/a.git");

        // Through a real delegation: the receiver's clone command names the scp-style URL exactly as sent.
        const { m1, m2 } = pair();
        withProject(m1, "app");
        registerUrl(m1, "git@bitbucket.org:acme/app.git");
        m1.ok(["delegate", "m2", "ssh work", "--brief", brief(m1), "--project", "app"]);
        expect(ensureNotes(m2)).toEqual([
            "projects/app is not cloned here: `bin/toli project ensure app git@bitbucket.org:acme/app.git` first",
        ]);
    });
});
