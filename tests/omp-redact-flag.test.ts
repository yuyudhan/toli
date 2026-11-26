import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { headlessCommand } from "../src/harness/harness.ts";
import { headlessOmpArgs } from "../src/harness/omp-args.ts";
import { tempDir } from "./helpers.ts";

const INPUT = {
    brief: "TOLI_BRIEF v1\ndo it",
    briefPath: "/w/data/projects/alpha/runs/r1/brief.md",
    maxMinutes: 30,
};

describe("the redaction-only extension flag of headless omp runs", () => {
    test("a run outside toli's root loads it with -e; one in the root, or a root without it, does not", () => {
        const root = tempDir("omp-root");
        const cwd = join(root, "projects", "alpha");
        const extension = join(root, "src", "harness", "redact-extension.ts");
        const input = { ...INPUT, cwd, root };
        expect(headlessCommand("omp", input).argv).not.toContain("-e");
        mkdirSync(join(root, "src", "harness"), { recursive: true });
        writeFileSync(extension, "export default function () {}\n");
        const argv = headlessCommand("omp", { ...input, session: { dir: join(root, "s") } }).argv;
        expect(argv.slice(argv.indexOf("-e"), argv.indexOf("-e") + 2)).toEqual(["-e", extension]);
        expect(argv.indexOf("-e")).toBeLessThan(argv.indexOf("--session-dir"));
        expect(headlessCommand("omp", { ...input, cwd: root }).argv).not.toContain("-e");
        expect(headlessOmpArgs("do it", root, null)).not.toContain("-e");
        expect(headlessCommand("claude", input).argv).not.toContain("-e");
    });
});
