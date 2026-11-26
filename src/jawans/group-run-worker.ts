// `bun group-run-worker.ts` (runGroupSync, src/jawans/group-run.ts): reads one GroupJob as JSON on stdin, runs it in a
// process group of its own (runGroup) and writes its GroupResult as JSON to stdout. A termination signal to this worker
// (Ctrl-C or a closed terminal reaching the command that started it, a supervisor's stop) stops the group, which those
// no longer reach by themselves, before the worker ends.
import { readFileSync, writeSync } from "node:fs";
import { CANCEL_SIGNALS, type GroupJob, runGroup } from "./group-run.ts";

const job = JSON.parse(readFileSync(0, "utf8")) as GroupJob;
const cancel = new AbortController();
for (const signal of CANCEL_SIGNALS) process.on(signal, () => cancel.abort(signal));
const result = Buffer.from(JSON.stringify(await runGroup(job, cancel.signal)));
let written = 0;
while (written < result.length) written += writeSync(1, result, written);
