// Provider rate/usage limits that name their reset, kept per harness and model (a model name such as
// `other/claude-sonnet-5-5` already names its provider or account). A scheduled job whose model is paused skips its
// due runs until the reset, with one inbox notice per job, and runs again by itself after it (src/jobs/tick.ts). A
// manual `toli job run` is never skipped, and a run on the model that gets through lifts the pause early. The lead
// service's headless turns record and honour the same pauses on the lead's model (src/fleet/lead.ts), and pause the
// same way on a broken login (`No API key`, an expired sign-in: noteAuth), probing it with one turn per AUTH_PROBE_MS.
import type { Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { now, readJson, withLock, writeJsonAtomic } from "../core/util.ts";
import type { AuthFailure } from "../harness/auth-output.ts";
import { type Harness, harnessConfig } from "../harness/harness.ts";
import { hitLimit, limitReset } from "../harness/limit-output.ts";
import { modelCatalog } from "../harness/model-catalog.ts";
import { limitPlan, type ModelChoice, resolveModel } from "../harness/models.ts";
import { addInboxItem } from "../records/inbox.ts";
import type { JobConfig } from "./jobs.ts";

export type LimitPause = {
    harness: Harness;
    /** The model the limit hit; null is the harness's default model. */
    model: string | null;
    /** When the provider said the limit resets. */
    until: string;
    /** When the run hit the limit. */
    at: string;
    /** The limit error as the run printed it. */
    error: string;
    /** Jobs already told they are paused until `until`. */
    noticed: string[];
    /** A broken login, not a limit: `until` is when one turn tries it again, and `fix` what the user runs. */
    auth?: { fix: string };
};

type LimitsFile = { limits: LimitPause[] };

/** A headless attempt's exit code, combined output, and stdout alone (omp's final message in print mode). */
export type Outcome = { code: number; output: string; stdout: string };

/** A rate/usage limit an attempt stopped on: when, the reset its error names, and the pause recorded for it. */
export type LimitHit = { at: Date; reset: Date | null; pause: LimitPause | null };

/** Longest limit error kept on a pause and quoted in its notice. */
const LIMIT_ERROR_CHARS = 300;

function loadPauses(): LimitPause[] {
    return readJson<LimitsFile>(paths.jobLimits(), { limits: [] }).limits;
}

function updatePauses(fn: (pauses: LimitPause[]) => LimitPause[]): void {
    withLock(paths.lock("job-limits"), () => {
        writeJsonAtomic(paths.jobLimits(), { limits: fn(loadPauses()) });
    });
}

function isFor(pause: LimitPause, harness: Harness, model: string | null): boolean {
    return pause.harness === harness && pause.model === model;
}

/** The pause on `model` still in force at `at`, or null once its reset has passed. */
export function activePause(harness: Harness, model: string | null, at: Date): LimitPause | null {
    return loadPauses().find((pause) => isFor(pause, harness, model) && new Date(pause.until) > at) ?? null;
}

/** The model a job runs on: its own tier, else its shape's work type, on this machine's omp tiers. */
export function jobModel(job: Pick<JobConfig, "tier" | "shape">): ModelChoice {
    return resolveModel("omp", { tier: job.tier ?? null, work: job.shape }, harnessConfig(), modelCatalog("omp"));
}

/**
 * After a headless attempt on `model`: null when it hit no rate/usage limit (a run that got through lifts any pause on
 * the model), else when it hit one and the reset the error names. A reset more than `minPauseMs` away pauses the model
 * until then, replacing an older pause on it; expired pauses are dropped.
 */
export function noteLimit(
    model: string | null,
    outcome: Pick<Outcome, "code" | "output">,
    minPauseMs = 0,
): LimitHit | null {
    if (!hitLimit(outcome.output, outcome.code)) {
        if (outcome.code === 0 && loadPauses().some((pause) => isFor(pause, "omp", model)))
            updatePauses((pauses) => pauses.filter((pause) => !isFor(pause, "omp", model)));
        return null;
    }
    const at = now();
    const reset = limitReset(outcome.output, at);
    if (reset === null || reset.getTime() - at.getTime() <= minPauseMs) return { at, reset, pause: null };
    const error = (outcome.output.trimEnd().split("\n").at(-1)?.trim() ?? "").slice(0, LIMIT_ERROR_CHARS);
    const pause: LimitPause = {
        harness: "omp",
        model,
        until: reset.toISOString(),
        at: at.toISOString(),
        error,
        noticed: [],
    };
    updatePauses((pauses) => [
        ...pauses.filter((entry) => !isFor(entry, "omp", model) && new Date(entry.until) > at),
        pause,
    ]);
    return { at, reset, pause };
}

/** How long a lead whose login is broken waits before one turn tries it again; a turn that gets through resumes it. */
export const AUTH_PROBE_MS = 10 * 60_000;

/**
 * After a headless attempt on `model` that stopped on a broken login: pause the model for `probeMs`, keeping the
 * outage's start and who was told of it when an earlier failure of the same outage paused it already (expired or not),
 * so one outage posts one notice. The pause lifts when a run on the model gets through (noteLimit).
 */
export function noteAuth(model: string | null, failure: AuthFailure, probeMs = AUTH_PROBE_MS): LimitPause {
    const at = now();
    return withLock(paths.lock("job-limits"), () => {
        const pauses = loadPauses();
        const earlier = pauses.find((entry) => isFor(entry, "omp", model) && entry.auth !== undefined);
        const pause: LimitPause = {
            harness: "omp",
            model,
            until: new Date(at.getTime() + probeMs).toISOString(),
            at: earlier?.at ?? at.toISOString(),
            error: failure.line.slice(0, LIMIT_ERROR_CHARS),
            noticed: earlier?.noticed ?? [],
            auth: { fix: failure.fix },
        };
        const kept = pauses.filter((entry) => !isFor(entry, "omp", model) && new Date(entry.until) > at);
        writeJsonAtomic(paths.jobLimits(), { limits: [...kept, pause] });
        return pause;
    });
}

/**
 * Run `attempt` on the job's model; one that stops on a rate/usage limit retries once on the model limitPlan names,
 * never waiting (the tick runs every minute). Returns the last attempt, its model, and the run's fallback note.
 */
export async function attemptWithinLimits(
    job: JobConfig,
    choice: ModelChoice,
    attempt: (model: string | null) => Promise<Outcome>,
): Promise<{ result: Outcome; model: string | null; fallback: string }> {
    const first = await attempt(choice.model);
    const limit = noteLimit(choice.model, first);
    if (limit === null) return { result: first, model: choice.model, fallback: "" };
    const run = { harness: "omp" as const, model: choice.model, tier: choice.tier, work: job.shape };
    const plan = limitPlan(run, limit.reset, limit.at, harnessConfig(), modelCatalog("omp"));
    if (plan.kind !== "switch") {
        const paused =
            limit.reset !== null && limit.reset > limit.at
                ? `; due runs paused until ${limit.reset.toISOString()}`
                : "";
        return {
            result: first,
            model: choice.model,
            fallback: `; hit a rate/usage limit, no retry (${plan.reason})${paused}`,
        };
    }
    const result = await attempt(plan.model);
    noteLimit(plan.model, result);
    return {
        result,
        model: plan.model,
        fallback: `; limit fallback ${choice.model ?? "default"} -> ${plan.model} (${plan.reason})`,
    };
}

/**
 * The pause that keeps `job` from its due runs at `at`, or null: its model hit a limit that resets later, and the
 * retry it would get (a same-tier alternative or an allowed lower tier) is no way round it. A lead's broken-login
 * pause never holds a job: its run records the failure itself (`failed: auth`, one raised result per outage).
 */
export function limitPauseFor(job: JobConfig, at: Date): LimitPause | null {
    const choice = jobModel(job);
    const pause = activePause("omp", choice.model, at);
    if (pause === null || pause.auth !== undefined) return null;
    const plan = limitPlan(
        { harness: "omp", model: choice.model, tier: choice.tier, work: job.shape },
        new Date(pause.until),
        at,
        harnessConfig(),
        modelCatalog("omp"),
    );
    return plan.kind === "switch" && activePause("omp", plan.model, at) === null ? null : pause;
}

/**
 * Mark `name` (a job, or the lead) told about `pause`; true only the first time, so each one posts one notice per
 * limit.
 */
export function claimNotice(pause: LimitPause, name: string): boolean {
    let first = false;
    updatePauses((pauses) =>
        pauses.map((entry) => {
            if (!isFor(entry, pause.harness, pause.model) || entry.noticed.includes(name)) return entry;
            first = true;
            return { ...entry, noticed: [...entry.noticed, name] };
        }),
    );
    return first;
}

/**
 * Tell this machine's lead that the job's due runs wait for the limit's reset: once per job and limit. Returns the line
 * to log when it posted the notice, else null.
 */
export function noticePause(machine: Machine, name: string, pause: LimitPause): string | null {
    if (!claimNotice(pause, name)) return null;
    const local = new Date(pause.until).toLocaleString("en-GB", { timeZoneName: "short" });
    const model = pause.model ?? "its default model";
    const body = [
        `${pause.harness} on ${model} hit a rate/usage limit at ${pause.at} that resets at ${local} (${pause.until}).`,
        `Due runs of job ${name} are skipped until then and resume by themselves after it; \`bin/toli job run ${name}\` still runs it now.`,
        "",
        "```text",
        pause.error,
        "```",
    ].join("\n");
    const path = addInboxItem(machine.name, `job ${name} paused until ${pause.until} (rate/usage limit)`, body);
    return `job ${name}: due runs paused until ${pause.until} (${pause.harness} ${model} limit); notice ${path}`;
}
