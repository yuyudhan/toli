// `bin/toli pr status --body` and the `body` field of `--json`: the live description, read back from the forge.
// Bitbucket's client is covered in tests/bitbucket.test.ts.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { forgeBox, invocations } from "./forge-box.ts";

// Each test runs real `bin/toli` processes against a stub gh/glab: one bun start under load can use up Bun's 5 s default.
setDefaultTimeout(60_000);

describe("toli pr status --body", () => {
    test("gh: --body prints the live description verbatim and --json carries it as body", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        const viewFile = join(fb.box.root, "gh-view.json");
        const view = {
            number: 12,
            title: "Add a",
            state: "OPEN",
            isDraft: false,
            headRefName: "feature",
            baseRefName: "main",
            url: "https://github.com/acme/app/pull/12",
            mergeable: "MERGEABLE",
            mergeStateStatus: "CLEAN",
            statusCheckRollup: [],
        };
        const bodyOf = () => fb.box.toli(["pr", "status", "app", "12", "--body"], { env: fb.env });
        const jsonOf = () => JSON.parse(fb.box.ok(["pr", "status", "app", "12", "--json"], { env: fb.env }));

        writeFileSync(viewFile, JSON.stringify({ ...view, body: "Edited on GitHub.\n\n- keeps b" }));
        expect(bodyOf()).toMatchObject({ code: 0, stdout: "Edited on GitHub.\n\n- keeps b\n" });
        expect(jsonOf().body).toBe("Edited on GitHub.\n\n- keeps b");
        const fields = invocations(fb.log).find((argv) => argv[2] === "view")?.[5] ?? "";
        expect(fields.split(",")).toContain("body");

        writeFileSync(viewFile, JSON.stringify({ ...view, body: "" }));
        expect(bodyOf()).toMatchObject({ code: 0, stdout: "" });
        expect(jsonOf().body).toBe("");

        writeFileSync(viewFile, JSON.stringify(view));
        expect(bodyOf()).toMatchObject({ code: 0, stdout: "" });
        expect(jsonOf().body).toBe("");
    });

    test("glab: --body prints the live MR description and --json carries it as body", () => {
        const fb = forgeBox("git@gitlab-ssh.corp.example:team/sub/app.git");
        const viewFile = join(fb.box.root, "glab-view.json");
        const view = {
            iid: 7,
            title: "T",
            state: "opened",
            draft: false,
            source_branch: "feature",
            target_branch: "main",
            web_url: "https://gitlab.corp.example/team/sub/app/-/merge_requests/7",
            detailed_merge_status: "mergeable",
        };
        const bodyOf = () => fb.box.toli(["pr", "status", "app", "7", "--body"], { env: fb.env });
        const jsonOf = () => JSON.parse(fb.box.ok(["pr", "status", "app", "7", "--json"], { env: fb.env }));

        writeFileSync(viewFile, JSON.stringify({ ...view, description: "Edited on GitLab.\n\nCloses #3" }));
        expect(bodyOf()).toMatchObject({ code: 0, stdout: "Edited on GitLab.\n\nCloses #3\n" });
        expect(jsonOf().body).toBe("Edited on GitLab.\n\nCloses #3");

        writeFileSync(viewFile, JSON.stringify({ ...view, description: "" }));
        expect(bodyOf()).toMatchObject({ code: 0, stdout: "" });
        expect(jsonOf().body).toBe("");

        // An MR opened without a description reads null; an entry may lack the field altogether.
        writeFileSync(viewFile, JSON.stringify({ ...view, description: null }));
        expect(jsonOf().body).toBe("");
        writeFileSync(viewFile, JSON.stringify(view));
        expect(bodyOf()).toMatchObject({ code: 0, stdout: "" });
        expect(jsonOf().body).toBe("");
    });

    test("--json with --body is refused, since --json already carries the body", () => {
        const fb = forgeBox("https://github.com/acme/app.git");
        const both = fb.box.toli(["pr", "status", "app", "12", "--json", "--body"], { env: fb.env });
        expect(both.code).toBe(1);
        expect(both.stderr).toContain("drop --body");
        expect(invocations(fb.log).filter((argv) => argv[1] === "pr")).toEqual([]);
    });
});
