// `bin/toli pr create` refuses, before any forge call, a head that cannot be the pull request meant (T1139): origin's
// default branch, the base itself, or a branch with no commits the base lacks on origin.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { forgeBox, invocations } from "./forge-box.ts";

// Each test runs real `bin/toli` processes against a stub gh: one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

describe("pr create refuses a default, base or empty source", () => {
    test("pr create refuses a source on origin's default branch, even by --head, and never calls gh", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        const create = ["pr", "create", "app", "--title", "T", "--body", "B", "--base", "develop"];
        const onDefault = fb.box.toli(create, { env: fb.env });
        expect(onDefault.code).toBe(1);
        expect(onDefault.stderr).toContain("the source main is origin's default branch");
        expect(onDefault.stderr).toContain("--head <branch>");

        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        const namedDefault = fb.box.toli([...create, "--head", "main"], { env: fb.env });
        expect(namedDefault.code).toBe(1);
        expect(namedDefault.stderr).toContain("the source main is origin's default branch");
        expect(invocations(fb.log).filter((argv) => argv[1] === "pr")).toEqual([]);
    });

    test("pr create refuses a source that is its own base, and never calls gh", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "develop"]);
        writeFileSync(join(fb.dir, "b.txt"), "b\n");
        fb.box.ok(["commit", "app", "-m", "add b", "--", "b.txt"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        const onBase = fb.box.toli(["pr", "create", "app", "--title", "T", "--body", "B", "--base", "develop"], {
            env: fb.env,
        });
        expect(onBase.code).toBe(1);
        expect(onBase.stderr).toContain("the source develop is the base branch itself");
        expect(onBase.stderr).toContain("--head <branch>");
        expect(invocations(fb.log).filter((argv) => argv[1] === "pr")).toEqual([]);
    });

    test("pr create refuses a source with no commits its base lacks, and never calls gh", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        fb.box.git(fb.dir, ["switch", "-c", "feature"]);
        fb.box.ok(["push", "app"], { env: fb.env });
        for (const base of [["--base", "main"], []]) {
            const empty = fb.box.toli(["pr", "create", "app", "--title", "T", "--body", "B", ...base], { env: fb.env });
            expect(empty.code).toBe(1);
            expect(empty.stderr).toContain(
                "origin/feature has no commits that origin/main lacks, so the pull request would be empty",
            );
        }
        expect(invocations(fb.log).filter((argv) => argv[1] === "pr")).toEqual([]);
    });
});
