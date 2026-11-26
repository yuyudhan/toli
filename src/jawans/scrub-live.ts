// Session dirs that toli's own records say are in use right now, which `bin/toli scrub` leaves alone (src/jawans/
// scrub-files.ts): a running headless job (state/runs/<runId>.json with a live pid) writes state/job-sessions/<runId>,
// and a lead turn, an open lead session or a `lead attach` writes state/lead/sessions. Jawan runs have their own
// records (src/jawans/runs.ts). Anything these records do not name is still protected by the open-file probe of
// `--apply` (src/jawans/open-files.ts).
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { paths } from "../core/paths.ts";
import { pidAlive, readJson } from "../core/util.ts";
import { readLeadState, turnPid } from "../fleet/lead-state.ts";
import { liveSession } from "../harness/session.ts";

export type LiveDir = { dir: string; reason: string };

const RUN_ID = /^[\w.-]+$/;

function runningJobs(): LiveDir[] {
    const dir = paths.runsDir();
    if (!existsSync(dir)) return [];
    const live: LiveDir[] = [];
    for (const file of readdirSync(dir).filter((name) => name.endsWith(".json"))) {
        const record = readJson<{ runId?: unknown; pid?: unknown }>(join(dir, file), {});
        if (typeof record.runId !== "string" || !RUN_ID.test(record.runId) || typeof record.pid !== "number") continue;
        // Jawan runs register here too; their session dirs are covered by their own records, not state/job-sessions.
        const dirOfJob = paths.jobSessionDir(record.runId);
        if (pidAlive(record.pid) && existsSync(dirOfJob))
            live.push({ dir: dirOfJob, reason: `${record.runId} (running)` });
    }
    return live;
}

function leadInUse(): boolean {
    const attach = existsSync(paths.leadAttach()) ? readJson<{ pid?: unknown } | null>(paths.leadAttach(), null) : null;
    return (
        turnPid(readLeadState()) !== null ||
        liveSession() !== null ||
        (typeof attach?.pid === "number" && pidAlive(attach.pid))
    );
}

/** The session dirs in use now, each with the name `scrub` reports for it. */
export function liveDirs(): LiveDir[] {
    return [
        ...runningJobs(),
        ...(leadInUse() ? [{ dir: paths.leadSessionsDir(), reason: "lead (turn or session running)" }] : []),
    ];
}
