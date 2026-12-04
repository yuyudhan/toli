// The prompt of one scheduled job run (docs/jobs.md): who and where it runs, the fixed rules for an unwatched run,
// the job's own prompt, and how to finish it.
import type { Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { userWordRule } from "../harness/guidance.ts";
import { projectCheckout } from "../projects/builtin.ts";
import { HOLD_RULE, projectHolds } from "../projects/notes.ts";
import type { JobConfig, Via } from "./jobs.ts";

export function buildPrompt(job: JobConfig, runId: string, via: Via, machine: Machine): string {
    const lines = [
        `[toli job ${job.name} ${runId}]`,
        `Scheduled toli job "${job.name}" on machine ${machine.name} (run ${runId}, via ${via}).`,
        "",
        "Rules for scheduled runs:",
        `- Your last step is the shell command \`bin/toli job finish ${job.name} ${runId}\` (exact form at the end): a run is recorded only through it. Printing the result as your final message records nothing.`,
        "- Never push, merge, or open a PR. Never ask questions: nobody is watching this run.",
        "- Put anything that needs the user's decision into the result instead of asking.",
        "- A result's `Needs <user>:` line opens with what is new for the user, the item first. When nothing new needs them, open it with `none`, `nothing`, `unchanged` or `not repeated` (context may follow): then the result is not marked [needs you].",
        userWordRule("Put it in the result instead."),
        HOLD_RULE,
        "- A recommended option is not an answer: a held task (`bin/toli needs`) waits until the user replies, so never act on its recommended or any other option, nor file, start or dispatch work that does. A headless run is refused `task answer`, a `task add` or `task start` that names a held task, and `spawn` or `resume` of any work but scout.",
        job.shape === "scout"
            ? "- This is a scout job: read and report only; do not edit files."
            : '- If the work needs a commit, use `bin/toli commit <project> -m "..." -- <paths>` on the current branch only.',
    ];
    if (job.project) lines.push("", `Project: ${job.project} at ${projectCheckout(job.project)}`);
    lines.push(...projectHolds());
    lines.push(
        "",
        "Job:",
        job.prompt,
        "",
        `Last step, required: run this shell command from ${paths.root()}, the result as its stdin:`,
        `bin/toli job finish ${job.name} ${runId} <<'EOF'`,
        "<result: the line the job asks for first, if any, then the outcome, evidence and anything needing a decision>",
        "EOF",
        "If this run found nothing to do and changed nothing, add --quiet after the run id (never for a failure).",
        "Run it even when the run failed or found nothing (--status failed after the run id for a failure); then stop.",
    );
    return lines.join("\n");
}
