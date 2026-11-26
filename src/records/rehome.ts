// `task rehome <machine>/T<n> [--reason "..."]`: the delegation's owner is gone (removed as a peer, out of the fleet,
// or silent; src/records/buried.ts), so this machine takes the work back as if the owner had handed it back: the
// `--for` task is queued again for another machine once no other delegation of it is open
// (src/records/delegation-sync.ts settle), and a late report from the old owner never puts the work back there.
import { Args } from "../core/args.ts";
import { now, out, ToliError } from "../core/util.ts";
import { loadBacklog, updateTask } from "./backlog.ts";
import { fleetId, splitFleetId } from "./delegation-report.ts";
import { settle } from "./delegation-sync.ts";

/** Run `task rehome`; false when `sub` is another subcommand. */
export function rehomeTaskCommand(sub: string, argv: string[]): boolean {
    if (sub !== "rehome") return false;
    const args = new Args(argv, { values: ["reason"] });
    args.maxPositional(1);
    const { machine, id } = splitFleetId(args.pos(0, "fleet id"));
    if (machine === null) throw new ToliError("task rehome needs a delegation's fleet id: <machine>/T<n>");
    const fid = fleetId(machine, id);
    const reason = args.str("reason")?.trim() || `${machine} is gone`;
    const local = loadBacklog().tasks.find(
        (task) => task.delegatedTo?.includes(fid) && task.status !== "done" && task.status !== "dropped",
    );
    if (local === undefined) throw new ToliError(`${fid} is no open delegation of a task here (bin/toli task list)`);
    const task = updateTask(local.id, (entry) => {
        const state = entry.delegates?.[fid];
        if (state?.handedBack !== undefined || state?.status === "done" || state?.status === "dropped")
            throw new ToliError(`${fid} is already ${state.handedBack === undefined ? state.status : "handed back"}`);
        // Recorded as a handback heard of only through a forwarder's update: dropped there, with the reason.
        entry.delegates = {
            ...entry.delegates,
            [fid]: {
                ...(state ?? { updatedAt: now().toISOString(), notes: 0 }),
                status: "dropped",
                handedBack: reason,
            },
        };
        entry.notes.push(`${fid} re-homed: ${reason}`);
        settle(entry, fid, "dropped", undefined, false);
    });
    out(`${task.id}\t${task.status}\t${fid} re-homed: ${reason}`);
    if (task.status === "queued") out(`dispatch ${task.id} on another machine now (toli-dispatch skill)`);
    return true;
}
