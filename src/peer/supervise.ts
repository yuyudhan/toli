// Keeping the HTTPS listener (src/peer/server.ts) up, docs/peers.md "The listener": the lead service (src/fleet/lead.ts)
// calls ensureListener every few seconds on a timer of its own, and doctor and `fleet check` report a configured
// listener that is down or behind the installed code (listenerProblem).
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { bunCommand } from "../core/bun-argv.ts";
import { codeRoot, paths } from "../core/paths.ts";
import { toliHolds } from "../core/pid-lock.ts";
import { pidAlive, readJson } from "../core/util.ts";
import { activeRuntime, runtimeSuperseded } from "../release/runtime.ts";
import { hasIdentity } from "./identity.ts";
import { controlRequest, type ListenerRecord, readListener } from "./server.ts";
import { peerSettings } from "./store.ts";

/** How long the lead waits for a listener on a replaced runtime to exit once asked to stop. */
const HANDOVER_MS = 5_000;

/**
 * The running listener's record, or null when none runs: a record whose pid a reboot handed to another program
 * (src/core/pid-lock.ts toliHolds) names no listener.
 */
export function liveListener(): ListenerRecord | null {
    const record = readListener();
    return record !== null && toliHolds(record.pid, paths.peerListener()) ? record : null;
}

/**
 * The code a listener the lead starts now runs, as bin/toli would pick it: the checkout's active snapshot, or this
 * process's own code when none is installed or it runs the working tree on purpose (TOLI_DEV, the tests).
 */
function installedCode(): string {
    if (process.env.TOLI_DEV || process.env.TOLI_ROOT) return codeRoot();
    const active = activeRuntime();
    return active !== null && existsSync(join(active, "src", "main.ts")) ? active : codeRoot();
}

/**
 * How a running listener is behind the code it should serve, or null when it is not: `self sync` (`upgrade`) has
 * replaced the snapshot it runs; the files it was started from now hold another version than the one it loaded (a
 * listener run from the working tree keeps its old code in memory while an upgrade moves the files under it, so a
 * 0.5.34 listener on a 0.7.5 checkout never pairs on first contact); or it runs another version than the installed
 * code (a listener started from the working tree, or from a snapshot since pruned, before `upgrade`; also a record
 * without `code`, written before 0.5.3). A noun phrase: doctor says `still runs <it>`, the lead log `on <it>`.
 */
function onReplacedRuntime(record: ListenerRecord): string | null {
    if (record.code !== undefined) {
        if (runtimeSuperseded(record.code, paths.root())) return "a replaced runtime";
        const onDisk = readJson<{ version?: string }>(join(record.code, "package.json"), {}).version;
        if (onDisk !== undefined && onDisk !== record.version)
            return `toli ${record.version}, but the code it was started from is now ${onDisk}`;
    }
    const installed = readJson<{ version?: string }>(join(installedCode(), "package.json"), {}).version;
    return installed !== undefined && installed !== record.version
        ? `toli ${record.version} (${installed} is installed)`
        : null;
}

/**
 * Why the configured listener does not serve (doctor, `fleet check`), or null when it runs the installed code or is
 * not wanted (`peer.listen` off, no identity yet).
 */
export function listenerProblem(): string | null {
    if (!peerSettings().listen || !hasIdentity()) return null;
    const running = liveListener();
    if (running === null)
        return "peer.listen is on but no peer listener runs (the lead service starts it within seconds; if it stays down: bin/toli lead status, then bin/toli lead install, or bin/toli peer serve)";
    const behind = onReplacedRuntime(running);
    if (behind !== null)
        return `the peer listener (pid ${running.pid}) still runs ${behind} (the lead service replaces it within seconds; if it stays: bin/toli lead install)`;
    return null;
}

/** The `peer serve` this process last started, until its record names it: one still loading is not started twice. */
let starting: number | null = null;

async function exitedWithin(pid: number, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (pidAlive(pid)) {
        if (Date.now() >= deadline) return false;
        await Bun.sleep(50);
    }
    return true;
}

/**
 * The lead service's listener supervision: when `peer.listen` is on and this installation has its peer identity
 * (`peer init`, which `upgrade` runs: a checkout that never opted in, a test sandbox included, never binds the
 * machine's addresses), keep one listener running the installed code. A listener that died is started again; one
 * behind the installed code (a runtime that `self sync` replaced, a version its files no longer hold, or another
 * version than the installed one) is asked to stop over the control socket and replaced at once, instead of serving
 * old code until its next rescan. The new one is started from the installed code even when this lead still runs an
 * older one (a long turn delays its own restart). Returns the log line when it acted (or, with TOLI_DRY_RUN, would
 * have), else null.
 */
export async function ensureListener(): Promise<string | null> {
    if (!peerSettings().listen || !hasIdentity()) return null;
    const running = liveListener();
    let replaced = "";
    if (running !== null) {
        starting = null;
        const behind = onReplacedRuntime(running);
        if (behind === null) return null;
        if (process.env.TOLI_DRY_RUN === "1")
            return `would replace the peer listener on ${behind} (pid ${running.pid}) (TOLI_DRY_RUN)`;
        await controlRequest("/stop", {});
        if (!(await exitedWithin(running.pid, HANDOVER_MS)))
            return `asked the peer listener on ${behind} (pid ${running.pid}) to stop; it still runs`;
        replaced = `stopped the peer listener on ${behind} (pid ${running.pid}); `;
    } else if (starting !== null && pidAlive(starting)) return null;
    if (process.env.TOLI_DRY_RUN === "1") return "would start the peer listener (TOLI_DRY_RUN)";
    const bin = join(installedCode(), "bin", "toli");
    mkdirSync(paths.logsDir(), { recursive: true });
    const log = openSync(paths.peerLog(), "a");
    const { TOLI_LEAD_TURN: _turn, ...env } = process.env;
    try {
        const child = spawn(...bunCommand([bin, "peer", "serve"]), {
            cwd: paths.root(),
            detached: true,
            stdio: ["ignore", log, log],
            env,
        });
        child.unref();
        starting = child.pid ?? null;
        return `${replaced}started the peer listener (pid ${child.pid ?? "?"})`;
    } finally {
        closeSync(log);
    }
}
