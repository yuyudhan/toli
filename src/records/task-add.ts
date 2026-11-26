// `task add <project> "<title>" [--shape ship|scout|verify] [--tier <t>] [--note "..."] [--brief <file|->]`: records a
// queued task. `--brief` saves the brief, read literally, as the task's brief file (src/jawans/brief-input.ts).
import { Args } from "../core/args.ts";
import { now, out } from "../core/util.ts";
import { parseOptionalTier } from "../harness/models.ts";
import { readJawanBrief, saveTaskBrief } from "../jawans/brief-input.ts";
import { findProject } from "../projects/projects.ts";
import { updateBacklog } from "./backlog.ts";
import { parseTaskShape } from "./task-shape.ts";

function add(argv: string[]): void {
    const args = new Args(argv, { values: ["shape", "note", "tier", "brief"] });
    args.maxPositional(2);
    const project = findProject(args.pos(0, "project")).name;
    const title = args.pos(1, "title");
    const { shape, verify } = parseTaskShape(args.str("shape"));
    const tier = parseOptionalTier(args.str("tier"));
    const note = args.str("note");
    const briefSource = args.str("brief");
    const brief = briefSource === undefined ? undefined : readJawanBrief(briefSource);
    const id = updateBacklog((backlog) => {
        const taskId = `T${backlog.nextId}`;
        backlog.nextId += 1;
        const stamp = now().toISOString();
        backlog.tasks.push({
            id: taskId,
            project,
            title,
            shape,
            status: "queued",
            ...(tier === undefined ? {} : { tier }),
            ...(verify ? { verify: true as const } : {}),
            notes: note === undefined ? [] : [note],
            createdAt: stamp,
            updatedAt: stamp,
        });
        return taskId;
    });
    if (brief !== undefined) saveTaskBrief(project, id, brief);
    out(id);
}

/** Run `task add`; false for any other subcommand. */
export function addTaskCommand(sub: string, argv: string[]): boolean {
    if (sub !== "add") return false;
    add(argv);
    return true;
}
