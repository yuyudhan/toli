// Shared setup for the Needs-you tests (needs.test.ts, needs-table.test.ts).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "./helpers.ts";

export type Option = { choice: string; outcome: string };
export type HeldJson = {
    id: string;
    status: string;
    question?: string;
    options?: Option[];
    recommend?: string;
    blocks?: string;
    heldAt?: string;
    notes: string[];
};

export const NOW = "2026-03-20T10:00:00Z";

export const DB_OPTIONS = [
    "--option",
    "postgres => migrate the schema today",
    "--option",
    "sqlite => ship as is, revisit later",
];

/** Two registered projects. Tasks only need the registration, so no clones are made (keeps these tests fast). */
export function twoProjects(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const project = (name: string) => ({
        name,
        url: `https://example.invalid/${name}.git`,
        mode: "commit",
        addedAt: "2026-01-01T00:00:00Z",
        workspace: "same-branch",
    });
    mkdirSync(join(box.root, "data"), { recursive: true });
    writeFileSync(
        join(box.root, "data", "projects.json"),
        JSON.stringify({ projects: [project("alpha"), project("beta")] }),
    );
    return box;
}

export function task(box: Sandbox, id: string): HeldJson {
    const found = (JSON.parse(box.ok(["task", "list", "--json"])) as HeldJson[]).find((entry) => entry.id === id);
    if (!found) throw new Error(`task ${id} not listed`);
    return found;
}
