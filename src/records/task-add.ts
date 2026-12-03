// `task add <project> "<title>" [--shape ship|scout|verify] [--tier <t>] [--note "..."] [--brief <file|->]`: records a
// queued task. `--brief` saves the brief, read literally, as the task's brief file (src/jawans/brief-input.ts).
import { Args } from "../core/args.ts";
import { now, out } from "../core/util.ts";
import { parseOptionalTier, type Tier } from "../harness/models.ts";
import { readJawanBrief, saveTaskBrief } from "../jawans/brief-input.ts";
import { refuseJobTaskWork } from "../jobs/run-guard.ts";
import { requireKnownProject } from "../projects/builtin.ts";
import { type Shape, updateBacklog } from "./backlog.ts";
import { parseTaskShape } from "./task-shape.ts";

/** A task to file: `shape` defaults to ship; an undefined `tier` or `note` is left out. */
export type NewTask = {
    project: string;
    title: string;
    shape?: Shape;
    verify?: boolean;
    tier?: Tier | undefined;
    note?: string | undefined;
};

/** File a queued task on this machine's backlog and return its id; the caller checked that `project` is known. */
export function addTask(entry: NewTask): string {
    return updateBacklog((backlog) => {
        const taskId = `T${backlog.nextId}`;
        backlog.nextId += 1;
        const stamp = now().toISOString();
        backlog.tasks.push({
            id: taskId,
            project: entry.project,
            title: entry.title,
            shape: entry.shape ?? "ship",
            status: "queued",
            ...(entry.tier === undefined ? {} : { tier: entry.tier }),
            ...(entry.verify === true ? { verify: true as const } : {}),
            notes: entry.note === undefined ? [] : [entry.note],
            createdAt: stamp,
            updatedAt: stamp,
        });
        return taskId;
    });
}

function add(argv: string[]): void {
    const args = new Args(argv, { values: ["shape", "note", "tier", "brief"] });
    args.maxPositional(2);
    const project = requireKnownProject(args.pos(0, "project"));
    const title = args.pos(1, "title");
    const { shape, verify } = parseTaskShape(args.str("shape"));
    const tier = parseOptionalTier(args.str("tier"));
    const briefSource = args.str("brief");
    const brief = briefSource === undefined ? undefined : readJawanBrief(briefSource);
    const note = args.str("note");
    refuseJobTaskWork("add a task", [title, note ?? "", brief ?? ""]);
    const id = addTask({ project, title, shape, verify, tier, note });
    if (brief !== undefined) saveTaskBrief(project, id, brief);
    out(id);
}

/** Run `task add`; false for any other subcommand. */
export function addTaskCommand(sub: string, argv: string[]): boolean {
    if (sub !== "add") return false;
    add(argv);
    return true;
}
