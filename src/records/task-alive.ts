// `task alive <id> [--json]`: whether a live jawan works on a task now, for a loop or helper that holds something on a
// task's behalf (a clone, a lock, a release phase owned by a rail's jawan) and must not keep holding it for a jawan
// that died (T4282: a release train logged "busy" against its dead owner for hours). Exits 0 while one does and 1 when
// none does, with the reason; `--json` prints `{ id, live, why }` either way. Liveness is the stale-task check's
// (src/records/stale.ts): a `bin/toli spawn` run by its record, a native subagent by its report and lead session
// (src/records/agents.ts). A task worked elsewhere (a `bin/toli remote` run, a delegation, a machine label) counts as
// live here: that machine holds it.
import { Args } from "../core/args.ts";
import { now, out, printJson, ToliError } from "../core/util.ts";
import { ACTIVE, type JawanRun, listRuns } from "../jawans/runs.ts";
import { agentState, nativeAgent } from "./agents.ts";
import { loadBacklog, type Task } from "./backlog.ts";
import { latestOfChain, staleTaskMinutes } from "./stale.ts";

export type Liveness = { id: string; live: boolean; why: string };

/** Whether a live jawan works on `task` at `at`, and why (or why not). */
export function taskLiveness(task: Task, runs: JawanRun[], at: Date): Liveness {
    const verdict = (live: boolean, why: string): Liveness => ({ id: task.id, live, why });
    if (task.status !== "active") return verdict(false, `${task.id} is ${task.status}`);
    const running = runs.find((run) => run.task === task.id && ACTIVE.includes(run.status));
    if (running !== undefined) return verdict(true, `run ${running.id} is ${running.status}`);
    const agent = task.agent;
    if (agent === undefined) return verdict(false, "no jawan recorded");
    if (agent.startsWith("j-")) {
        const named = runs.find((run) => run.id === agent);
        if (named === undefined) return verdict(false, `run ${agent} has no record`);
        const latest = latestOfChain(named, runs);
        return verdict(ACTIVE.includes(latest.status), `run ${latest.id} is ${latest.status}`);
    }
    if (!nativeAgent(task)) return verdict(true, `worked elsewhere (agent: ${agent})`);
    const state = agentState(task, at, staleTaskMinutes());
    switch (state.state) {
        case "live":
            return verdict(true, `agent ${agent} runs`);
        case "session":
            return verdict(false, `agent ${agent} died with its lead session ${state.pid}`);
        case "orphaned":
            return verdict(false, `agent ${agent} died with its lead session ${state.pid} (no end reported)`);
        case "ended":
            return verdict(false, `agent ${agent} ended at ${state.at}`);
        case "silent":
            return verdict(false, `agent ${agent} stopped reporting at ${state.since}`);
    }
}

/** Run `task alive <id> [--json]`: 0 while a live jawan works on the task, 1 when none does. */
export function taskAliveCommand(argv: string[]): number {
    const args = new Args(argv, { booleans: ["json"] });
    args.maxPositional(1);
    const id = args.pos(0, "id").toUpperCase();
    const task = loadBacklog().tasks.find((entry) => entry.id === id);
    if (task === undefined) throw new ToliError(`unknown task "${id}"`);
    const liveness = taskLiveness(task, listRuns(), now());
    if (args.bool("json")) printJson(liveness);
    else out(`${id}: ${liveness.live ? "live" : "no live jawan"}: ${liveness.why}`);
    return liveness.live ? 0 : 1;
}
