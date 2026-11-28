import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeCommit } from "../src/projects/commit.ts";
import { git, head, repo, useGitEnv } from "./commit-fixture.ts";

// safeCommit runs real git plumbing and a gitleaks scan per commit (tests/commit.test.ts).
setDefaultTimeout(180_000);
useGitEnv();

test("--merge --resolved refuses every conflict marker git writes, nested rename/rename ones included", () => {
    const dir = repo({
        a: "a1\na2\na3\n",
        b: "b1\nb2\nb3\n",
        "README.md": "Title\n=====\n\nintro\n",
    });
    // Both sides rename a different file to c and edit the other's source: ort merges each rename's contents,
    // then the two results, so c holds 7-long conflicts around 8-long ones.
    git(dir, ["switch", "--quiet", "-c", "upstream"]);
    git(dir, ["mv", "a", "c"]);
    writeFileSync(join(dir, "c"), "a1\nUPA\na3\n");
    writeFileSync(join(dir, "b"), "b1\nUPB\nb3\n");
    writeFileSync(join(dir, "README.md"), "Upstream title\n=====\n\nintro\n");
    git(dir, ["commit", "--quiet", "-am", "upstream"]);
    git(dir, ["switch", "--quiet", "main"]);
    git(dir, ["mv", "b", "c"]);
    writeFileSync(join(dir, "c"), "b1\nMAINB\nb3\n");
    writeFileSync(join(dir, "a"), "a1\nMAINA\na3\n");
    writeFileSync(join(dir, "README.md"), "Main title\n=====\n\nintro\n");
    git(dir, ["commit", "--quiet", "-am", "main"]);
    const before = head(dir);

    expect(() => safeCommit({ dir, paths: [], merge: "upstream", message: "Merge" })).toThrow(
        "merging upstream has conflicts in README.md, c",
    );
    // merge-tree exits 1 on a conflict, which the git helper treats as failure.
    const mergeTree = Bun.spawnSync([
        "git",
        "-C",
        dir,
        "merge-tree",
        "--write-tree",
        "--no-messages",
        "main",
        "upstream",
    ]);
    const tree = mergeTree.stdout.toString().split("\n")[0] ?? "";
    const merged = git(dir, ["show", `${tree}:c`]);
    expect(merged).toContain("\n<<<<<<<< main:c\n");
    const resolve = () =>
        safeCommit({ dir, paths: ["c", "README.md"], merge: "upstream", resolved: true, message: "Merge" });
    writeFileSync(join(dir, "README.md"), "Merged title\n=====\n\nintro\n");
    const refusals: [string, string][] = [
        [`${merged}\n`, "<<<<<<<"],
        ["b1\n<<<<<<<< main:c\nMAINB\n========\nUPB\n>>>>>>>> up:b\nb3\n", "<<<<<<<<"],
        ["b1\nMAINB\n========\nUPB\n>>>>>>>> up:b\nb3\n", "========"],
        ["b1\nMAINB\n|||||||| base:b\nb2\nb3\n", "||||||||"],
        ["b1\nMAINB\r\n|||||||\r\nb2\r\nb3\n", "|||||||"],
        ["b1\n=======\nb3\n>>>>>>> up\n", "======="],
    ];
    for (const [text, marker] of refusals) {
        writeFileSync(join(dir, "c"), text);
        expect(resolve).toThrow(`c still has a merge conflict marker ${marker};`);
    }
    expect(head(dir)).toBe(before);

    // A Markdown heading underlined with `=`, 7 or 8 long, in a conflicted file is no marker.
    writeFileSync(join(dir, "c"), "b1\nUPB\nb3\na1\nMAINA\na3\n");
    writeFileSync(join(dir, "README.md"), "Merged title\n=======\n\nSection\n========\n\nintro\n");
    const landed = resolve();
    expect(git(dir, ["show", `${landed.sha}:README.md`])).toBe("Merged title\n=======\n\nSection\n========\n\nintro");
    expect(git(dir, ["ls-tree", "--name-only", landed.sha]).split("\n")).toEqual(["README.md", "c"]);
});

test("any commit refuses a file holding a whole conflict, never a lone marker-shaped line", () => {
    const dir = repo();
    const block = (size: number) =>
        `x\n${"<".repeat(size)} HEAD\nmine\n${"=".repeat(size)}\ntheirs\n${">".repeat(size)} other\ny\n`;
    for (const size of [7, 8]) {
        writeFileSync(join(dir, "notes.txt"), block(size));
        expect(() => safeCommit({ dir, paths: ["notes.txt"], message: "Notes" })).toThrow(
            `notes.txt holds a merge conflict (${"<".repeat(size)}, ${"=".repeat(size)} and ${">".repeat(size)} lines)`,
        );
    }
    // Markers of different lengths are no conflict git wrote, nor is an underline or a start marker alone.
    writeFileSync(join(dir, "notes.txt"), "x\n<<<<<<< HEAD\nmine\n========\ntheirs\n>>>>>>> other\n");
    writeFileSync(join(dir, "README.md"), "Title\n=======\n\n<<<<<<< not a conflict\n");
    expect(safeCommit({ dir, paths: ["notes.txt", "README.md"], message: "Docs" }).files).toEqual([
        "README.md",
        "notes.txt",
    ]);
});
