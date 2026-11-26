// The probes behind the setup checklist (src/setup/checklist.ts) that touch the machine outside TOLI_ROOT: tools on
// PATH, harness logins, the scheduler tick, git's hooks path, the lead service and the NetBird login. Tests replace
// them with fixed answers.
import { git } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { isJsonObject, run } from "../core/util.ts";
import { leadServiceStatus } from "../fleet/lead-service.ts";
import {
    configuredHarnesses,
    defaultHarness,
    HARNESSES,
    type Harness,
    harnessLogin,
    harnessPath,
    SPECS,
} from "../harness/harness.ts";
import { scheduleStatus } from "../jobs/schedule.ts";

export type HarnessReadiness = {
    /** The first harness found installed with a usable (or uncheckable) login. */
    ready: Harness | null;
    detail: string;
    /** Installed harnesses whose CLI reports no login. */
    loggedOut: Harness[];
};

/** The lead service as the scheduler reports it (src/fleet/lead-service.ts `leadServiceStatus`). */
export type LeadServiceFacts = { installed: boolean; running: boolean; detail: string };

/**
 * The NetBird client: `absent` when `netbird` is not on PATH, `connected` when `netbird status --json` reports its
 * management server connected, else `logged-out` (signed out, or its daemon down), each with what it said.
 */
export type NetbirdLogin = { state: "absent" | "connected" | "logged-out"; detail: string };

/** Probes that touch the machine outside TOLI_ROOT; tests replace them. */
export type SetupProbe = {
    which(tool: string): string | null;
    harness(): HarnessReadiness;
    scheduler(): SchedulerFacts;
    hooksPath(): string | null;
    leadService(): LeadServiceFacts;
    netbird(): NetbirdLogin;
};

/** Harnesses to try, the jawan default first, stopping at the first ready one so session start stays fast. */
function harnessOrder(): Harness[] {
    let preferred: Harness[] = [];
    try {
        preferred = [defaultHarness(), ...configuredHarnesses()];
    } catch {
        // An invalid harness block in config/machine.json is reported by `bin/toli doctor`; try every harness here.
    }
    return [...new Set([...preferred, ...HARNESSES])];
}

function liveHarnessReadiness(): HarnessReadiness {
    const loggedOut: Harness[] = [];
    for (const harness of harnessOrder()) {
        if (harnessPath(harness) === null) continue;
        const login = harnessLogin(harness);
        if (login.loggedIn === false) {
            loggedOut.push(harness);
            continue;
        }
        const state = login.loggedIn === null ? "login not checkable" : "logged in";
        return { ready: harness, detail: `${SPECS[harness].label} installed, ${state}: ${login.detail}`, loggedOut };
    }
    return {
        ready: null,
        detail:
            loggedOut.length > 0
                ? `installed but not logged in: ${loggedOut.map((harness) => SPECS[harness].label).join(", ")}`
                : `none of ${HARNESSES.join(", ")} is on PATH`,
        loggedOut,
    };
}

export type SchedulerFacts = {
    scheduler: string;
    installed: boolean;
    loaded: boolean;
    /** The `bin/toli` an installed tick runs when that is another toli checkout; null when it runs this one. */
    otherBin: string | null;
    /** The absolute bun this checkout's installed tick runs when that file is gone; null when it exists. */
    missingBun: string | null;
    /** A crontab tick line left beside a launchd or systemd tick (two ticks a minute). */
    cronLeftover: boolean;
};

/** How long `netbird status --json` may take before the client counts as not answering. */
const NETBIRD_STATUS_MS = 5_000;

function liveNetbirdLogin(): NetbirdLogin {
    if (Bun.which("netbird", { PATH: process.env.PATH ?? "" }) === null)
        return { state: "absent", detail: "netbird is not on PATH" };
    const result = run(["netbird", "status", "--json"], { timeoutMs: NETBIRD_STATUS_MS });
    let status: unknown = null;
    try {
        status = JSON.parse(result.stdout);
    } catch {
        // Not JSON: a daemon that is down or needs a login prints a line instead.
    }
    const management = isJsonObject(status) && isJsonObject(status.management) ? status.management : null;
    if (result.code === 0 && management?.connected === true)
        return { state: "connected", detail: "management connected" };
    const said = (result.stderr || result.stdout).trim().split("\n")[0] ?? "";
    const detail = said !== "" && management === null ? said : `management not connected (exit ${result.code})`;
    return { state: "logged-out", detail };
}

export function liveProbe(): SetupProbe {
    return {
        which: (tool) => Bun.which(tool, { PATH: process.env.PATH ?? "" }),
        harness: liveHarnessReadiness,
        scheduler: scheduleStatus,
        hooksPath: () => {
            const result = git(paths.root(), ["config", "--get", "core.hooksPath"]);
            return result.code === 0 ? result.stdout.trim() : null;
        },
        leadService: leadServiceStatus,
        netbird: liveNetbirdLogin,
    };
}
