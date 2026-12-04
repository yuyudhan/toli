// One headless turn of this machine's lead (src/fleet/lead.ts, docs/sardars.md): its prompt, the omp run with its
// output in logs/lead.log, and the fresh conversation that replaces one omp can no longer resume.
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { hasMachine, loadMachine } from "../core/config.ts";
import { adoptLoginEnv } from "../core/login-env.ts";
import { paths } from "../core/paths.ts";
import { addressName } from "../core/persona.ts";
import { NO_USER_TMUX } from "../core/tmux-env.ts";
import { now, withLock, writeJsonAtomic } from "../core/util.ts";
import { authFailure } from "../harness/auth-output.ts";
import { type BrokerOutage, noteOmpRun } from "../harness/broker.ts";
import { leadGuidance, userWordRule } from "../harness/guidance.ts";
import { harnessConfig } from "../harness/harness.ts";
import { resolveModel } from "../harness/models.ts";
import { headlessOmpFlags } from "../harness/omp-args.ts";
import { type LimitHit, type LimitPause, noteAuth, noteLimit } from "../jobs/limit-pause.ts";
import { HOLD_RULE, projectHolds } from "../projects/notes.ts";
import type { LeadDispatch } from "./dispatch.ts";
import { currentFull, currentStop, fullText, LEAD_TURN_ENV, STOP_RULE, stopText } from "./full.ts";
import { type LeadState, leadLock, readLeadState } from "./lead-state.ts";

/** What omp prints when a resumed conversation's model is no longer available; the group is that model. */
const MODEL_RESTORE_FAILURE = /Could not restore model (\S+?)[.,;:]?(?:\s|$)/;

/**
 * A rate/usage limit whose reset is at most this far off keeps the plain retry on the next pass; a later reset pauses
 * the lead's turns until it (src/jobs/limit-pause.ts).
 */
const LEAD_PAUSE_MIN_MS = 120_000;

/** The omp model of the lead's turns: the configured one, which a new conversation starts on. */
export function leadModel(): string | null {
    return resolveModel("omp", {}, harnessConfig()).model;
}

export function machineName(): string {
    return hasMachine() ? loadMachine().name : "(unnamed)";
}

/** One timestamped line in logs/lead.log (the service's own stdout and stderr go there too). */
export function logLine(line: string): void {
    mkdirSync(paths.logsDir(), { recursive: true });
    appendFileSync(paths.leadLog(), `${now().toISOString()} ${line}\n`);
}

/**
 * The prompt of one headless turn: who and where the lead is, the per-turn lead guidance, the rules that differ when
 * nobody is watching (no questions, no waiting, dispatch only through `bin/toli spawn`, or under `lead.dispatch:
 * "subagents"` no dispatch at all, the work left unacknowledged for the interactive Sardar), and the wake items.
 * A maintenance STOP (`lead full --stop`) replaces the dispatch rules: the turn starts and delegates nothing.
 */
export function headlessPrompt(machine: string, wake: string, dispatch: LeadDispatch): string {
    const user = addressName();
    const full = currentFull();
    const stop = currentStop();
    const subagents = dispatch === "subagents";
    const dispatchRules =
        stop !== null
            ? [
                  `- This machine is under a ${stopText(stop)}. Start no jawan and delegate nothing in this turn (\`bin/toli spawn\` and \`bin/toli resume\` refuse): ${STOP_RULE}. Record what arrives and say what waits for the clear.`,
              ]
            : [
                  subagents
                      ? '- Start no jawan in this turn: on this machine jawans run only as the interactive Sardar\'s own subagents (config/machine.json `lead.dispatch: "subagents"`), so `bin/toli spawn`, `bin/toli resume` and queued-run starts refuse here. Never use native or harness subagents either. Leave each item that needs a jawan to the interactive Sardar and say what waits.'
                      : "- Dispatch jawans ONLY with `bin/toli spawn --task T<n> --brief <file>`: it returns at once and the result arrives as a later wake. Never use native or harness subagents, and never wait for or poll a jawan.",
                  ...(full === null
                      ? []
                      : [
                            `- This machine is ${fullText(full)}: start no jawan here (\`bin/toli spawn\` refuses in this turn). Delegate each task to the shortest queue with \`bin/toli delegate <machine> "<title>" --brief <file>\` (\`bin/toli fleet queues\`).`,
                        ]),
              ];
    return [
        `[toli lead ${machine}] headless turn`,
        "",
        leadGuidance(),
        "",
        "[toli] Headless rules for this turn:",
        `- You are this machine's lead between conversations. Nobody reads this reply live; ${user} reads it when he attaches (\`bin/toli lead attach\`), so keep it to what happened and what waits on him.`,
        ...dispatchRules,
        `- Never ask questions: a decision for ${user} is \`bin/toli task hold <id> --question "..." --option "<choice> => <then>"\` with 2-4 options (the Needs-you queue).`,
        userWordRule(
            "Hold it in the Needs-you queue instead: `bin/toli task escalate <machine>/T<n>` for another machine's held task, `bin/toli task hold <id>` for your own.",
        ),
        HOLD_RULE,
        '- Work for another machine goes by `bin/toli delegate <machine> "<title>" --brief <file>`, never `bin/toli remote`. Reply to another machine\'s lead with `bin/toli talk <machine> "<words>"`.',
        '- A message from another machine that starts with `TOLI_BRIEF` (or one part of it, `1/3`) is work sent by the wrong road, never a question for the user: never `task hold` it; reply with `bin/toli talk <machine> "<words>"` asking it to send that work with `bin/toli delegate <this machine> "<title>" --brief <file>`, which arrives as a task you run.',
        `- A message from another machine's lead marked \`- kind: sardar\` (a status ask, a chase, an order "Decided by <machine> Sardar") is yours: answer it with \`bin/toli talk <machine> "<words>"\` or do it, and never \`task hold\` it for ${user}. Only a \`- kind: user-question\` message asks for his word, and toli holds that one in the Needs-you queue by itself.`,
        `- A delegated task's question (\`<machine>/T<n> held\`) is yours to answer: \`bin/toli task answer <machine>/T<n> "<answer>"\`. Only one that needs ${user} (push, merge, release, money, security, destructive, taste) goes to \`bin/toli task escalate <machine>/T<n>\`.`,
        subagents
            ? "- Acknowledge only what you settled. Each ack command is a watermark that covers every older item of its stream, so run it `--through` the stamp of the last item before the first one you leave (`bin/toli inbox ack --through <stamp>` / `bin/toli job ack --through <stamp>`), and none for a stream whose first item you leave. What stays unacknowledged stays unread and wakes the interactive Sardar's next session."
            : "- After handling the items, run every ack command the wake text below ends with (`bin/toli inbox ack --through <stamp>` / `bin/toli job ack --through <stamp>`): each covers exactly the items it showed, and anything newer stays unread and wakes the next turn.",
        ...projectHolds(),
        "",
        wake,
    ].join("\n");
}

export type Claim = {
    wake: string;
    resume: string | null;
    turn: number;
    dispatch: LeadDispatch;
};

function recordOmpPid(pid: number): void {
    withLock(leadLock(), () => {
        writeJsonAtomic(paths.leadState(), { ...readLeadState(), ompPid: pid } satisfies LeadState);
    });
}

/**
 * Run omp once for the claimed turn, resuming `resume` (a new conversation when null, on the configured omp model),
 * with its output appended to logs/lead.log; resolves to omp's exit code and what it wrote.
 */
async function runOmp(claim: Claim, resume: string | null): Promise<{ code: number; output: string }> {
    const root = paths.root();
    const sessions = paths.leadSessionsDir();
    mkdirSync(sessions, { recursive: true });
    mkdirSync(paths.logsDir(), { recursive: true });
    const model = resume === null ? leadModel() : null;
    const argv = [
        ...headlessOmpFlags(root, root, null, { dir: sessions, resume: resume ?? undefined }),
        ...(model === null ? [] : ["--model", model]),
        headlessPrompt(machineName(), claim.wake, claim.dispatch),
    ];
    const logFd = openSync(paths.leadLog(), "a");
    let start = 0;
    let code = 1;
    let output = "";
    try {
        writeSync(
            logFd,
            `\n=== ${now().toISOString()} lead turn ${claim.turn}${resume === null ? " (new conversation)" : ""} ===\n`,
        );
        start = fstatSync(logFd).size;
        const program = argv[0] ?? "omp";
        const resolved = Bun.which(program, { PATH: process.env.PATH ?? "" });
        if (resolved === null) {
            writeSync(logFd, `${program}: command not found\n`);
            return { code: 127, output: "" };
        }
        // The service starts toli with PATH alone; omp needs the login profile's provider keys.
        adoptLoginEnv();
        const proc = Bun.spawn([resolved, ...argv.slice(1)], {
            cwd: root,
            env: { ...process.env, ...NO_USER_TMUX, [LEAD_TURN_ENV]: "headless" },
            stdin: "ignore",
            stdout: logFd,
            stderr: logFd,
        });
        recordOmpPid(proc.pid);
        code = await proc.exited;
        output = await Bun.file(paths.leadLog()).slice(start).text();
        writeSync(logFd, `=== ${now().toISOString()} lead turn ${claim.turn} exited ${code} ===\n`);
    } finally {
        closeSync(logFd);
    }
    return { code, output };
}

/**
 * How a turn ended: omp's exit code, the broker outage when omp stopped at startup on its auth broker, the rate/usage
 * limit it stopped on (with the pause on the lead's model a far reset records), and the pause a broken login (`No API
 * key`, an expired sign-in) records on the lead's model.
 */
export type TurnEnd = { code: number; broker: BrokerOutage | null; limit: LimitHit | null; auth: LimitPause | null };

/**
 * Run the claimed turn. A conversation omp cannot resume because the model it is pinned to is gone
 * (`SessionModelRestoreError`) would fail every turn, so it is moved to state/lead/sessions/retired/ and the same wake
 * runs at once in a fresh conversation on the configured model. An omp that stopped because its auth broker is
 * unreachable is recorded as broker-down (src/harness/broker.ts), not as a failed turn.
 */
export async function runTurn(claim: Claim): Promise<TurnEnd> {
    const first = await runOmp(claim, claim.resume);
    const pinned =
        first.code === 0 || claim.resume === null ? undefined : MODEL_RESTORE_FAILURE.exec(first.output)?.[1];
    if (pinned === undefined || claim.resume === null) return ended(first);
    const retired = join(paths.leadSessionsDir(), "retired");
    mkdirSync(retired, { recursive: true });
    renameSync(claim.resume, join(retired, basename(claim.resume)));
    const model = leadModel() ?? "omp's default model";
    logLine(
        `lead turn ${claim.turn}: ${claim.resume} is pinned to ${pinned}, which omp cannot restore; retired to ${retired}, starting a fresh lead conversation on ${model} with the pending wake`,
    );
    return ended(await runOmp(claim, null));
}

function ended(run: { code: number; output: string }): TurnEnd {
    const broker = noteOmpRun(run.output, run.code);
    if (broker !== null) return { code: run.code, broker, limit: null, auth: null };
    const failure = run.code === 0 ? null : authFailure(run.output, run.code);
    if (failure !== null) return { code: run.code, broker, limit: null, auth: noteAuth(leadModel(), failure) };
    return { code: run.code, broker, limit: noteLimit(leadModel(), run, LEAD_PAUSE_MIN_MS), auth: null };
}
