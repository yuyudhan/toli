// The prompt of one scheduled job run (docs/jobs.md): who and where it runs, the fixed rules for an unwatched run,
// the job's own prompt, and how to finish it.
import type { Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { userWordRule } from "../harness/guidance.ts";
import { projectCheckout } from "../projects/builtin.ts";
import type { JobConfig, Via } from "./jobs.ts";

export function buildPrompt(job: JobConfig, runId: string, via: Via, machine: Machine): string {
    const lines = [
        `[toli job ${job.name} ${runId}]`,
        `Scheduled toli job "${job.name}" on machine ${machine.name} (run ${runId}, via ${via}).`,
        "",
        "Rules for scheduled runs:",
        "- Never push, merge, or open a PR. Never ask questions: nobody is watching this run.",
        "- Put anything that needs the user's decision into the result instead of asking.",
        userWordRule("Put it in the result instead."),
        job.shape === "scout"
            ? "- This is a scout job: read and report only; do not edit files."
            : '- If the work needs a commit, use `bin/toli commit <project> -m "..." -- <paths>` on the current branch only.',
    ];
    if (job.project) lines.push("", `Project: ${job.project} at ${projectCheckout(job.project)}`);
    lines.push(
        "",
        "Job:",
        job.prompt,
        "",
        `When done, pipe the final result (outcome, evidence, anything needing a decision) from ${paths.root()} into:`,
        `bin/toli job finish ${job.name} ${runId} <<'EOF'`,
        "<result>",
        "EOF",
        "If this run found nothing to do and changed nothing, add --quiet after the run id (never for a failure).",
    );
    return lines.join("\n");
}
