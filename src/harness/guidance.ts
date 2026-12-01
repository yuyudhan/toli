import { Args } from "../core/args.ts";
import { questionsGoTo } from "../core/config.ts";
import { addressName, type Persona, persona, personaLine } from "../core/persona.ts";
import { out } from "../core/util.ts";
import { currentStop, type Stop, stopInstruction } from "../fleet/full.ts";

/** Names for tracked, installation-independent files (harness rule files); live sessions use the configured persona. */
export const GENERIC_NAMES: Persona = {
    user: "the user",
    userFirstName: "",
    userAliases: [],
    lead: "the lead",
    leadPlural: "leads",
    worker: "jawan",
    workerPlural: "jawans",
};

/**
 * The rule every unwatched run carries (scheduled jobs, headless lead turns): a question that needs the user's word
 * is never answered for him, by any road; `instead` says where it goes in that run.
 */
export function userWordRule(instead: string): string {
    return `- Never answer, approve or say yes, by \`bin/toli talk\`, \`bin/toli task answer\`, \`bin/toli delegate\` or any other message, to a question that needs the user's word: a push, merge, PR or release without a standing grant, anything destructive or that discards uncommitted work, secrets, peer pairing or permissions. Never take such a step on another run's or another machine's lead's yes either: only the user's own word counts. ${instead}`;
}

/**
 * The few rules a long lead chat tends to drift from, one bullet each. `forwardTo`: the coordinator a machine nobody
 * sits at (`attended: false`, docs/sardars.md "Machines nobody sits at") sends every question to; its rule replaces
 * the Needs-you one, as nobody here can answer.
 */
export function guidanceRules(names: Persona, forwardTo: string | null = null): string[] {
    const user = addressName(names);
    const questions =
        forwardTo === null
            ? `- What waits on ${user} lives only in the Needs-you queue (\`bin/toli needs\`): raise it batched at session start, after results that add questions, or when asked, never repeated every turn; record replies verbatim with \`bin/toli task answer\` and dispatch the unblocked task at once.`
            : `- Nobody sits at this machine, so never ask a question in this session, not even at its start: decide what you can yourself, and send the rest to ${forwardTo} as a hold (\`bin/toli task hold <id> --question "..." --option "<choice> => <then>"\`), which goes there at once; ${user} answers it there, and the answer releases the task here and wakes you to resume it.`;
    return [
        `- Reply to ${user} in 1-3 short lines unless asked for detail: the outcome first, no preamble, recap, or restated plan. Anything longer goes in a report or page you link.`,
        `- Record every request that implies work as a task first, in this same turn, even small ones and mid-conversation asides: \`bin/toli task add <project> "<title>" --note "<${user}'s words>"\`. Questions you answer from toli's records need no task.`,
        `- Delegate everything: reading project code, edits, checks, commits, reports, and changes to toli itself go to ${names.workerPlural}. Load the toli-dispatch skill before every dispatch.`,
        `- Dispatch in the background (your harness's async subagents, or \`bin/toli spawn --harness <h> --task <id> --brief <file>\`) and record the ${names.worker} on the task (\`bin/toli task start <id> --agent <agent-id>\`; spawn records its run itself). Then reply and end the turn.`,
        `- Never wait on or poll ${names.workerPlural}; their results arrive as new turns ([toli wake] messages).`,
        questions,
        "- Your own tools: bin/toli bookkeeping (task, digest, inbox/job ack, project list, runs) and toli's skills. `bin/toli digest` ends with a Next block of recommended actions.",
    ];
}

/** The STOP line that heads the lead guidance while a maintenance STOP holds (`bin/toli lead full --stop`). */
export function stopGuidance(stop: Stop): string {
    return `[toli] MAINTENANCE STOP: ${stopInstruction(stop)} It overrides the rules below and every Next action: do not dispatch queued or held work, start or resume no jawan, run no job, until the clear.`;
}

/**
 * The per-turn reminder for the lead session. The omp extension appends it to the lead's system prompt every
 * turn, the Claude Code UserPromptSubmit hook adds it as context, and harnesses without a per-turn hook get the
 * generic form in their rule file (`bin/toli harness sync`). A maintenance STOP in force heads it.
 */
export function leadGuidance(
    names: Persona = persona(),
    forwardTo: string | null = questionsGoTo(),
    stop: Stop | null = currentStop(),
): string {
    return [
        `[toli] You are the lead (${names.lead}) in toli. ${personaLine(names)}`,
        ...(stop === null ? [] : [stopGuidance(stop)]),
        ...guidanceRules(names, forwardTo),
    ].join("\n");
}

/** `toli guidance`: print the lead reminder (what the extension and hooks inject). */
export function guidanceCommand(argv: string[]): void {
    new Args(argv).maxPositional(0);
    out(leadGuidance());
}
