// `bin/toli delegate`: hand one task to another machine's lead (docs/sardars.md). The target's
// `bin/toli delegation receive` (src/fleet/delegation-receive.ts) adds it to that machine's own backlog (owned there,
// `delegatedBy` naming this machine), saves the brief, and posts it to that machine's inbox, which wakes its lead; that
// lead dispatches its own jawans. The task's results and questions come back by themselves
// (src/records/delegation-report.ts).
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import { type FleetMachine, fleetMachine, loadMachine, otherFleetMachines } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { out, requireName, stamp, ToliError, warn } from "../core/util.ts";
import { parseOptionalTier } from "../harness/models.ts";
import { BRIEF_HEADER, followBriefPointer, readBriefText } from "../jawans/brief-input.ts";
import { type Delivered, queuedText, sendNow } from "../jobs/outbox.ts";
import { QUICK_MS } from "../peer/client.ts";
import { bodyLimit, TITLE_MAX } from "../peer/envelope.ts";
import { loadProjects } from "../projects/projects.ts";
import { loadBacklog, type Task, updateTask } from "../records/backlog.ts";
import { splitFleetId } from "../records/delegation-report.ts";
import {
    delegatesSlice,
    forwardChain,
    landSending,
    noteSending,
    recordDelegation,
} from "../records/delegation-sync.ts";
import { addInboxItem } from "../records/inbox.ts";
import { placementRefusal } from "../records/placement.ts";
import { parseShape } from "../records/task-shape.ts";
import { withoutCredentials } from "./clone-url.ts";
import { DEFAULT_PROJECT, type Delegation, delegationKey, parseDelegation } from "./delegation-receive.ts";
import { probeMachine } from "./fleet-probe.ts";
import { rankMachines, refusalOf, verifyOnlyText, type Work } from "./pick.ts";
import {
    briefHash,
    duplicateOf,
    duplicateText,
    ledgeredText,
    type Placing,
    placingKeys,
    ticketKey,
} from "./placement.ts";
import { ledgeredAnywhere } from "./placement-local.ts";
import { queuedCopy } from "./queued-delegations.ts";
import { railCovers, railReason } from "./rail.ts";
import { type FleetEntry, localResources } from "./resources.ts";

const ACCEPTED = /^delegation-accepted (\S+) (created|existing)$/m;
/** The receiver's line when it handed a new task back at once (a ship task for a project it marked verify-only). */
const HANDED_BACK = /^delegation-handed-back (.+)$/m;
/**
 * The outbox title of a delegation: the receiver refuses one over TITLE_MAX characters (src/peer/envelope.ts), so a
 * longer title goes trimmed to DELEGATION_TITLE_MAX with an ellipsis, and whole in the note.
 */
const TITLE_PREFIX = "delegate ";
const DELEGATION_TITLE_MAX = TITLE_MAX - TITLE_PREFIX.length;
/** A `T<n>` word in a brief; the receiver decides which occurrences are ids (src/fleet/delegation-receive.ts). */
const BARE_TASK_ID = /\bT\d+\b/g;
/**
 * How long the placement checks ask the target alone before the rest of the fleet (placementCheck): a peer answers
 * within half a second on a loaded lead when asked alone.
 */
const TARGET_HEAD_MS = 1_500;

/**
 * Record the target's answer to a delivered delegation on the `--for` task (src/records/delegation-sync.ts
 * `recordDelegation`): it counts as active with that id as its jawan, so oversight does not call it stale, and a done
 * or dropped `--for` task (its earlier delegation was given up) is reopened; while the task's own jawan works on it,
 * the delegation is a slice that only reports back. The delegation is no longer `sending`. Returns the fleet id.
 */
export function acceptDelegation(delegation: Delegation, stdout: string): string {
    const accepted = ACCEPTED.exec(stdout);
    if (!accepted) throw new ToliError(`the target did not accept the delegation: ${stdout.trim() || "no output"}`);
    const id = accepted[1] as string;
    const forTask = delegation.fromTask;
    if (forTask !== undefined && loadBacklog().tasks.some((task) => task.id === forTask)) {
        updateTask(forTask, (task) => {
            recordDelegation(task, id, `delegated to ${id}: ${delegation.title}`, delegation.verify === true);
            landSending(task, splitFleetId(id).machine ?? "", delegation.id);
        });
    }
    return id;
}

/**
 * The outbox hook (the minute tick's delivery, or a pull's acknowledgement): a queued delegation that landed is
 * recorded here and wakes this lead.
 */
export function onOutboxDelivered({ item, stdout }: Delivered): void {
    if (item.kind !== "delegation") return;
    const delegation = parseDelegation(item.body);
    const id = acceptDelegation(delegation, stdout);
    const existing = ACCEPTED.exec(stdout)?.[2] === "existing";
    const handedBack = HANDED_BACK.exec(stdout)?.[1];
    const target = item.to?.name ?? "the target";
    addInboxItem(
        delegation.from,
        `delegated ${id}: ${delegation.title}`,
        existing
            ? `The delegation queued for ${target} was already there as ${id} (an earlier copy landed first); no second task was made.`
            : handedBack !== undefined
              ? `The delegation queued for ${target} landed as ${id} and was handed back at once: ${handedBack}`
              : `The delegation queued for ${target} has landed as ${id}.\nIts lead dispatches it; the result comes back here as a wake.`,
    );
}

/** `next by queue: <machine>` (the machine `pick` would choose instead of `skip`, from the entries already probed). */
function nextByQueue(entries: FleetEntry[], work: Work, skip: string): string {
    const local = localResources();
    const pick = rankMachines(
        [
            {
                machine: local.machine,
                local: true,
                reachable: true,
                available: local.available,
                reasons: local.reasons,
                resources: local,
            },
            ...entries.filter((probed) => probed.machine !== skip),
        ],
        work,
    );
    const next =
        pick.machine === null
            ? "no other machine qualifies"
            : `next by queue: ${pick.machine}${pick.local ? ", this machine" : ""}`;
    return `${next} (bin/toli pick --project ${work.name})`;
}

/**
 * The placement checks of `target` for `work` (src/fleet/pick.ts refusalOf: full, declines, verify-only, a busy
 * branch-per-task clone, a build memory need it cannot fit, memory or disk past its own thresholds), of the whole fleet
 * for the same work already open on
 * another machine (src/fleet/placement.ts duplicateOf), and of every machine's release ledger, this one's included, for
 * a ticket of `keys` already on a release line (ledgeredOf); all only when `checks.refuse` (not `--force`).
 * `refusal`: why the work must not go there, with the machine `pick` would choose instead when the target is the
 * problem; null when it may go, or the target cannot be asked now (its own `delegation receive` then answers).
 * `railWarning` (when `checks.rail`): the target is a release rail for the project (`lead rail`), so the work goes
 * with a warning naming that machine; a rail is never a refusal here. Every machine is asked within one wait of
 * QUICK_MS, which the send shares: the target alone first, and the rest of the fleet once it answered or after
 * TARGET_HEAD_MS. Asked side by side with every machine, a loaded lead took 2-5 s to read answers a peer gives in half
 * a second alone, and reported the target unanswered (T4596). `unanswered` says why the target did not answer in all
 * of it, and the send then only queues. A machine that does not answer, or publishes none of a check's data, passes
 * that check.
 */
async function placementCheck(
    target: FleetMachine,
    work: Work,
    placing: Placing,
    keys: readonly string[],
    checks: { refuse: boolean; rail: boolean },
): Promise<{ refusal: string | null; railWarning: string | null; unanswered?: string }> {
    const deadline = performance.now() + QUICK_MS;
    const own = probeMachine(target, QUICK_MS);
    const { promise: headStart, resolve } = Promise.withResolvers<void>();
    const head = setTimeout(resolve, TARGET_HEAD_MS);
    await Promise.race([own, headStart]);
    clearTimeout(head);
    const left = Math.max(1, deadline - performance.now());
    const others = otherFleetMachines().filter((machine) => machine.name !== target.name);
    const entries = await Promise.all([own, ...others.map((machine) => probeMachine(machine, left))]);
    const duplicate = checks.refuse ? duplicateOf(entries, placing, target.name) : null;
    if (duplicate !== null)
        return { refusal: `not sent: ${duplicateText(duplicate)}; --force sends it anyway`, railWarning: null };
    const ledgered = checks.refuse ? ledgeredAnywhere(entries, placing.self, keys, placing.verify) : null;
    if (ledgered !== null)
        return { refusal: `not sent: ${ledgeredText(ledgered)}; --force sends it anyway`, railWarning: null };
    const entry = entries.find((probed) => probed.machine === target.name);
    if (entry === undefined || entry.resources === null) {
        if (performance.now() < deadline) return { refusal: null, railWarning: null };
        return {
            refusal: null,
            railWarning: null,
            unanswered: `${target.name} gave no answer within ${QUICK_MS / 1000} s (${entry?.reasons.join("; ") ?? "not probed"})`,
        };
    }
    if (checks.refuse) {
        const reason = refusalOf(entry.resources, work, { rail: false });
        if (reason !== null) {
            const how = nextByQueue(entries, work, target.name);
            if (reason === verifyOnlyText(work.name))
                return {
                    refusal: [
                        `not sent: ${target.name} is verify-only for ${work.name} (it takes no ship work for it);`,
                        `${how}; verify work goes with --verify; --force sends it anyway`,
                    ].join(" "),
                    railWarning: null,
                };
            return {
                refusal: `not sent to ${target.name}: ${reason}; ${how}; --force sends it anyway`,
                railWarning: null,
            };
        }
    }
    const rail = entry.resources.queue?.rail;
    if (!checks.rail || rail === undefined || !railCovers(rail, work.name)) return { refusal: null, railWarning: null };
    const how = nextByQueue(entries, work, target.name);
    return {
        refusal: null,
        railWarning: `${target.name} is a ${railReason(rail, work.name)}; ${how}; --rail-ok sends it without this warning`,
    };
}

/**
 * The brief that goes for `--for` `forEntry` when this machine received that task by delegation: the brief it was
 * received with (data/projects/<p>/briefs/<id>.md, saved by src/fleet/delegation-receive.ts), with `brief` after it as
 * this machine's addendum unless `brief` already carries it whole. So work forwarded on reaches the next machine with
 * the original sender's checks and acceptance, never only a local note or a header pointing at a file here.
 */
function forwardedBrief(brief: string, forEntry: Task | undefined, self: string): string {
    if (forEntry?.delegatedBy === undefined) return brief;
    const file = join(paths.projectBriefsDir(forEntry.project), `${forEntry.id}.md`);
    if (!existsSync(file)) return brief;
    const received = followBriefPointer(readFileSync(file, "utf8"), file).brief.trimEnd();
    if (received === "" || brief.includes(received)) return brief;
    const lines = brief.trim().split("\n");
    const addendum = (lines[0]?.trim() === BRIEF_HEADER ? lines.slice(1) : lines).join("\n").trim();
    warn(`forwarding ${forEntry.id}: the brief goes as received (${file}), with --brief's text as an addendum`);
    return addendum === ""
        ? `${received}\n`
        : `${received}\n\n## Addendum from ${self} (forwarding its ${forEntry.id})\n\n${addendum}\n`;
}

/**
 * `delegate <machine> "<title>" --brief <file|-> [--project p] [--note "..."] [--for T<n>] [--shape s] [--verify]
 * [--tier t] [--force] [--rail-ok]`. Prints the fleet id, or that the delegation is queued for the tick while the
 * target is unreachable. Unless `--force`, the placement checks run first (placementCheck): work another machine
 * already has open is refused naming it, and so is a target that is full, declines the project, marked it verify-only
 * (ship work that is not verify work: `--verify`, or a `--for` task that is verify work, goes to it), holds its
 * branch-per-task clone busy, or is past its own memory or disk threshold, naming the next machine. Ship work,
 * verify work included, to a release rail for the project (`lead rail`) goes with a warning naming the next machine,
 * unless `--rail-ok`; `--force` does not skip that warning. A `--for` task records the delegation as `sending` until
 * its receipt lands, so the owner's report (a hand-back on arrival) is taken for it even when it comes first.
 */
export async function delegateCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, {
        values: ["brief", "project", "note", "for", "shape", "tier"],
        booleans: ["force", "verify", "rail-ok"],
    });
    args.maxPositional(2);
    const targetName = requireName("machine", args.pos(0, "machine"));
    const given = args.pos(1, "title").trim();
    if (given === "") throw new ToliError("delegate needs a task title");
    const trimmed = given.length > DELEGATION_TITLE_MAX;
    const title = trimmed ? `${given.slice(0, DELEGATION_TITLE_MAX - 1)}…` : given;
    const self = loadMachine().name;
    if (targetName === self)
        throw new ToliError(
            "that is this machine: add the task here (`bin/toli task add`) and dispatch your own jawan",
        );
    const target = fleetMachine(targetName);
    const briefSource = args.str("brief");
    if (briefSource === undefined)
        throw new ToliError("delegate needs --brief <file> (or --brief - to read it from stdin)");
    const pointed = followBriefPointer(readBriefText(briefSource), briefSource);
    for (const target of pointed.followed) warn(`the brief only points at ${target}: its text goes instead`);
    if (pointed.brief.trim() === "") throw new ToliError(`${briefSource} is empty`);
    const project = args.str("project");
    if (project !== undefined) requireName("project", project);
    const forTask = args.str("for")?.toUpperCase();
    const backlog = loadBacklog().tasks;
    const forEntry = forTask === undefined ? undefined : backlog.find((task) => task.id === forTask);
    if (forTask !== undefined && forEntry === undefined)
        throw new ToliError(`unknown task "${forTask}" (--for names this machine's own task)`);
    const refusal = forEntry === undefined ? null : placementRefusal(forEntry);
    if (refusal !== null) throw new ToliError(`not sent: ${refusal}`);
    const brief = forwardedBrief(pointed.brief, forEntry, self);
    // This machine's own tasks the brief names: the receiver rewrites only these to `<self>/T<n>` (rewriteBriefIds).
    const ownIds = new Set(backlog.map((task) => task.id));
    const senderTasks = [...new Set(brief.match(BARE_TASK_ID) ?? [])].filter((id) => ownIds.has(id));
    const upstream = forwardChain(forEntry);
    const slice = delegatesSlice(forEntry);
    const verify = args.bool("verify") || forEntry?.verify === true;
    const shape = parseShape(args.str("shape"), verify ? "ship" : (forEntry?.shape ?? "ship"));
    if (verify && shape !== "ship")
        throw new ToliError("--verify is ship work's check: it goes with --shape ship (or no --shape)");
    const force = args.bool("force");
    const tier = parseOptionalTier(args.str("tier"));
    const givenNote = args.str("note");
    const note = trimmed
        ? [`full title: ${given}`, ...(givenNote === undefined ? [] : [givenNote])].join("\n")
        : givenNote;
    if (trimmed)
        warn(
            `the title is ${given.length} characters; it goes trimmed to ${DELEGATION_TITLE_MAX} (the receiver refuses longer), and whole in the task's note`,
        );
    const url = project === undefined ? undefined : loadProjects().find((entry) => entry.name === project)?.url;
    const delegation: Delegation = {
        id: `${self}-${stamp()}-${process.pid}`, // parallel runs never share an id, nor their outbox copy (T4054)
        from: self,
        title,
        brief,
        ...(forTask === undefined ? {} : { fromTask: forTask }),
        ...(project === undefined ? {} : { project }),
        senderTasks,
        ...(url ? { url: withoutCredentials(url) } : {}), // never a token to the peer (T5008)
        ...(note === undefined ? {} : { note }),
        shape,
        ...(verify ? { verify: true as const } : {}),
        ...(tier === undefined ? {} : { tier }),
        ...(upstream.length === 0 ? {} : { upstream }),
        ...(slice ? { slice: true as const } : {}),
        ...(force ? { force: true as const } : {}),
    };
    const body = JSON.stringify(delegation);
    const size = Buffer.byteLength(body);
    if (size > bodyLimit("delegation"))
        throw new ToliError(
            `the delegation is ${size} bytes; a delegation takes at most ${bodyLimit("delegation")} (the receiver refuses larger ones): shorten the brief`,
        );
    const earlier = queuedCopy(target.name, delegation, force);
    let unanswered: string | undefined;
    const checks = { refuse: !force, rail: shape === "ship" && !args.bool("rail-ok") };
    if (checks.refuse || checks.rail) {
        // The clone is the receiving lead's to make (its task's notes name the command), so no clone check here. The
        // project's build memory need, as registered here, must fit the target (`project set --build-memory`).
        const name = project ?? DEFAULT_PROJECT;
        const need = loadProjects().find((entry) => entry.name === name)?.buildMemoryMB;
        const work: Work = {
            name,
            urlKnown: true,
            shape,
            verify,
            ...(need === undefined ? {} : { buildMemoryMB: need }),
        };
        const check = await placementCheck(
            target,
            work,
            {
                project: work.name,
                shape,
                verify,
                ticket: ticketKey(title, brief),
                briefHash: briefHash(brief),
                self,
                ...(forTask === undefined ? {} : { forTask }),
                key: delegationKey(delegation),
            },
            placingKeys(given, brief),
            checks,
        );
        if (check.refusal !== null) throw new ToliError(check.refusal);
        if (check.railWarning !== null) warn(check.railWarning);
        unanswered = check.unanswered;
    }
    if (earlier?.sending === true) {
        out(
            `already queued for ${target.name} (${earlier.delegation.id}) and being sent now: its task id arrives here as a wake; do not delegate it again`,
        );
        return 0;
    }
    // The same work already queued goes now as that copy, under its id: never a second one for the target to receive.
    const sending = earlier?.delegation ?? delegation;
    const outboxId = `delegation-${sending.id}`;
    if (earlier !== null) rmSync(join(paths.outboxDir(), `${outboxId}.json`), { force: true });
    if (forTask !== undefined) updateTask(forTask, (task) => noteSending(task, target.name, sending.id));
    const sent = sendNow(
        self,
        target,
        "delegation",
        `${TITLE_PREFIX}${sending.title}`,
        JSON.stringify(sending),
        outboxId,
        unanswered,
    );
    if (!sent.delivered) {
        // A refusal is final and the item already sits in state/outbox/cancelled/: nothing is queued to retry.
        if (sent.refused !== undefined) {
            if (forTask !== undefined) updateTask(forTask, (task) => landSending(task, target.name, sending.id));
            throw new ToliError(queuedText(target.name, sent));
        }
        // Queued, never failed: the copy waits in the outbox and lands by itself, so the lead must not place it again.
        if (earlier !== null) {
            out(
                `already queued for ${target.name} (${sending.id}), not delivered yet: ${sent.error}; that copy goes when it can, and its task id arrives here as a wake once it lands; do not delegate it again`,
            );
            return 0;
        }
        out(
            sent.pulled
                ? `${queuedText(target.name, sent)}; its task id arrives here as a wake once it lands (${sending.id}); do not delegate it again`
                : `queued for ${target.name} (${sending.id}), not delivered yet: ${sent.error}; the minute tick retries, and its task id arrives here as a wake once it lands; do not delegate it again`,
        );
        return 0;
    }
    const id = acceptDelegation(sending, sent.stdout);
    const existing = ACCEPTED.exec(sent.stdout)?.[2] === "existing";
    const handedBack = HANDED_BACK.exec(sent.stdout)?.[1];
    if (handedBack !== undefined) {
        out(
            `${target.name} handed ${id} back at once: ${handedBack}${forTask === undefined ? "" : `; ${forTask} stays queued here`}`,
        );
        return 1;
    }
    out(
        `delegated to ${id}${forTask === undefined ? "" : ` (for ${forTask})`}: ${target.name}'s lead dispatches it${existing ? " (it was already there: no second task was made)" : ""}`,
    );
    return 0;
}
