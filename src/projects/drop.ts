// `bin/toli project drop`: unregister a project, refusing a clone with uncommitted or unpushed work, and delete its
// clone or data only when asked.
import { existsSync, readlinkSync, rmSync, unlinkSync } from "node:fs";
import { Args } from "../core/args.ts";
import { gitOk, isGitRepo, unpushedBranches } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { out, ToliError } from "../core/util.ts";
import { isLinked } from "./link.ts";
import { findProject, updateProjects } from "./projects.ts";

export function projectDropCommand(argv: string[]): void {
    const args = new Args(argv, { booleans: ["delete-clone", "delete-data"] });
    args.maxPositional(1);
    const name = args.pos(0, "name");
    findProject(name);
    const dir = paths.projectDir(name);
    // A linked checkout is the user's own: dropping it removes only toli's symlink, so its state never blocks a drop.
    const linked = isLinked(name);
    if (!linked && isGitRepo(dir)) {
        const dirty = gitOk(dir, ["status", "--porcelain"]);
        if (dirty !== "") throw new ToliError(`refusing: projects/${name} has uncommitted changes:\n${dirty}`);
        const unpushed = unpushedBranches(dir);
        if (unpushed.length > 0) {
            throw new ToliError(`refusing: projects/${name} has unpushed commits on ${unpushed.join(", ")}`);
        }
    }
    updateProjects((projects) => {
        const index = projects.findIndex((entry) => entry.name === name);
        if (index !== -1) projects.splice(index, 1);
    });
    const removed: string[] = [];
    if (args.bool("delete-clone") && linked) {
        const target = readlinkSync(dir);
        unlinkSync(dir);
        removed.push(`the symlink projects/${name} (its checkout ${target} is untouched)`);
    } else if (args.bool("delete-clone") && existsSync(dir)) {
        rmSync(dir, { recursive: true, force: true });
        removed.push(`projects/${name}`);
    }
    const data = paths.projectDataDir(name);
    if (args.bool("delete-data") && existsSync(data)) {
        rmSync(data, { recursive: true, force: true });
        removed.push(`data/projects/${name}`);
    }
    const kept = [
        ...(isLinked(name) ? [`link kept at projects/${name} -> ${readlinkSync(dir)}`] : []),
        ...(!isLinked(name) && existsSync(dir) ? [`clone kept at projects/${name}`] : []),
        ...(existsSync(data) ? [`data kept at data/projects/${name}`] : []),
    ];
    out(
        `dropped ${name}${removed.length > 0 ? ` and deleted ${removed.join(" and ")}` : ""}${kept.length > 0 ? ` (${kept.join("; ")})` : ""}`,
    );
}
