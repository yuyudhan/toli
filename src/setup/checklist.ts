// The install-level setup checklist behind `bin/toli setup status`: one item per step, with a stable id, its state,
// who closes it, and the exact fix. Probes that touch the machine outside TOLI_ROOT (src/setup/probe.ts) are
// injectable for tests.
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { hasMachine, loadFleet, loadMachine, type Machine } from "../core/config.ts";
import { paths } from "../core/paths.ts";
import { addressName, DEFAULT_PERSONA, persona } from "../core/persona.ts";
import { isJsonObject, readJson } from "../core/util.ts";
import { SPECS } from "../harness/harness.ts";
import { syncHarness } from "../harness/sync.ts";
import { CRON_LEFTOVER_WARNING, missingBunWarning } from "../jobs/schedule.ts";
import { hasIdentity } from "../peer/identity.ts";
import { loadProjects } from "../projects/projects.ts";
import { liveProbe, type SetupProbe } from "./probe.ts";

export const SETUP_ITEM_IDS = [
    "tools",
    "machine",
    "persona",
    "first-name",
    "harness-sync",
    "harness-cli",
    "scheduler",
    "lead-service",
    "local",
    "git-hooks",
    "fleet",
    "peer-identity",
    "netbird",
    "project",
] as const;
export type SetupItemId = (typeof SETUP_ITEM_IDS)[number];

/** done: nothing to do. missing: counts as a remaining step. optional: offered once, never counted. */
export type SetupState = "done" | "missing" | "optional";

/**
 * Who closes the item. user: needs the user's answer or action (a login). lead-command: one `bin/toli` bookkeeping
 * command that writes only toli's own records. jawan: changes outside toli's records (installs,
 * launchd/systemd/crontab, git config, tracked files), so a jawan does it.
 */
export type SetupWho = "user" | "jawan" | "lead-command";

export type SetupItem = {
    id: SetupItemId;
    title: string;
    status: SetupState;
    who: SetupWho;
    detail: string;
    /** The exact command, or the question to ask the user followed by the command that records the answer. */
    fix: string;
};

function message(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function toolsItem(probe: SetupProbe): SetupItem {
    const gitPath = probe.which("git");
    return gitPath
        ? {
              id: "tools",
              title: "Bun and git",
              status: "done",
              who: "jawan",
              detail: `bun ${Bun.version}, git ${gitPath}`,
              fix: "",
          }
        : {
              id: "tools",
              title: "Bun and git",
              status: "missing",
              who: "jawan",
              detail: `bun ${Bun.version}; git is not on PATH`,
              fix: "install git (macOS: xcode-select --install; Debian/Ubuntu: sudo apt install git)",
          };
}

const MACHINE_FIX =
    "Question: what should this machine be called, is it the coordinator (the machine you talk to) or a worker, can the other machines ssh into it, and does anyone sit at it? Then: bin/toli init --name <machine> --role coordinator (a worker adds --coordinator-ssh <host> --coordinator-root <path>; a machine nothing can ssh into adds --inbound off, so it pulls its messages; a worker nobody sits at adds --attended off, so its questions go to the coordinator)";

function machineItem(): SetupItem {
    const base = { id: "machine" as const, title: "Machine config (config/machine.json)", who: "user" as const };
    if (!hasMachine()) return { ...base, status: "missing", detail: "config/machine.json missing", fix: MACHINE_FIX };
    try {
        const machine = loadMachine();
        return { ...base, status: "done", detail: `${machine.name} (${machine.role})`, fix: "" };
    } catch (error) {
        return { ...base, status: "missing", detail: message(error), fix: MACHINE_FIX };
    }
}

function personaItem(): SetupItem {
    const base = { id: "persona" as const, title: "Persona names (config/persona.json)", who: "user" as const };
    const defaults = `the user "${DEFAULT_PERSONA.user}", the lead ${DEFAULT_PERSONA.lead}, workers ${DEFAULT_PERSONA.workerPlural}`;
    const fix = `Question: keep the default names (${defaults}) or pick your own? Custom names go in config/persona.json: {"user": "...", "lead": "...", "leadPlural": "...", "worker": "...", "workerPlural": "..."}`;
    if (!existsSync(paths.persona()))
        return { ...base, status: "optional", detail: `defaults in use (${defaults})`, fix };
    try {
        const names = persona();
        return {
            ...base,
            status: "done",
            detail: `the user "${names.user}", the lead ${names.lead}, workers ${names.workerPlural}`,
            fix: "",
        };
    } catch (error) {
        return { ...base, status: "missing", detail: message(error), fix };
    }
}

const FIRST_NAME_FIX =
    'Question: what is your first name? The lead then calls you "<first name> <user>", and paired machines can name you. Then: bin/toli setup first-name <name> (a machine nobody sits at: bin/toli setup first-name --none)';

function firstNameItem(): SetupItem {
    const base = { id: "first-name" as const, title: "Your first name (config/persona.json)", who: "user" as const };
    const raw = readJson<unknown>(paths.persona(), {});
    if (!isJsonObject(raw) || !("userFirstName" in raw))
        return { ...base, status: "missing", detail: "not asked yet", fix: FIRST_NAME_FIX };
    const names = persona();
    const detail =
        names.userFirstName === ""
            ? `no person at this machine (addressed as "${names.user}")`
            : `addressed as "${addressName(names)}"`;
    return { ...base, status: "done", detail, fix: "" };
}

function harnessSyncItem(): SetupItem {
    const base = { id: "harness-sync" as const, title: "Harness shims in sync", who: "jawan" as const };
    const drift = syncHarness(paths.root(), true).filter((result) => result.state !== "ok");
    return drift.length === 0
        ? { ...base, status: "done", detail: "CLAUDE.md, .claude, .agents, .cursor, .pi, .omp/agents in sync", fix: "" }
        : {
              ...base,
              status: "missing",
              detail: `out of date: ${drift.map((result) => `${result.path} (${result.state})`).join(", ")}`,
              fix: "bin/toli harness sync",
          };
}

function harnessCliItem(probe: SetupProbe): SetupItem {
    const base = { id: "harness-cli" as const, title: "A harness CLI installed and logged in" };
    const readiness = probe.harness();
    if (readiness.ready !== null) return { ...base, status: "done", who: "jawan", detail: readiness.detail, fix: "" };
    const first = readiness.loggedOut[0];
    if (first !== undefined)
        return {
            ...base,
            status: "missing",
            who: "user",
            detail: readiness.detail,
            fix: `log in yourself (it may open a browser): ${SPECS[first].login}`,
        };
    return {
        ...base,
        status: "missing",
        who: "jawan",
        detail: readiness.detail,
        fix: `install one (the default jawan harness is omp: ${SPECS.omp.install}), then the user logs in (docs/harnesses.md)`,
    };
}

function schedulerItem(probe: SetupProbe): SetupItem {
    const base = {
        id: "scheduler" as const,
        title: "Scheduler tick (bin/toli job tick every minute)",
        who: "jawan" as const,
    };
    const status = probe.scheduler();
    if (status.otherBin !== null)
        return {
            ...base,
            status: "missing",
            who: "user",
            detail: `${status.scheduler} tick runs ${status.otherBin}, not this checkout`,
            fix: `Question: move this machine's tick from ${status.otherBin} to this checkout? Then: bin/toli schedule install`,
        };
    if (status.missingBun !== null)
        return {
            ...base,
            status: "missing",
            detail: missingBunWarning(status.missingBun),
            fix: "bin/toli schedule install",
        };
    if (status.cronLeftover)
        return { ...base, status: "missing", detail: CRON_LEFTOVER_WARNING, fix: "bin/toli schedule install" };
    return status.installed && status.loaded
        ? { ...base, status: "done", detail: `${status.scheduler} installed and loaded`, fix: "" }
        : {
              ...base,
              status: "missing",
              detail: `${status.scheduler} ${status.installed ? "installed" : "not installed"}, ${status.loaded ? "loaded" : "not loaded"}`,
              fix: "bin/toli schedule install",
          };
}

function localItem(): SetupItem {
    const base = { id: "local" as const, title: "Private helpers dir (local/) seeded", who: "lead-command" as const };
    const wanted = [
        paths.localScriptsDir(),
        paths.localHooksDir(),
        paths.helpersConfig(),
        join(paths.localDir(), "README.md"),
    ];
    const absent = wanted.filter((path) => !existsSync(path));
    return absent.length === 0
        ? { ...base, status: "done", detail: "local/scripts, local/hooks, helpers.json, README.md present", fix: "" }
        : {
              ...base,
              status: "missing",
              detail: `absent: ${absent.map((path) => path.slice(paths.root().length + 1)).join(", ")}`,
              fix: "bin/toli setup seed-local",
          };
}

function gitHooksItem(probe: SetupProbe): SetupItem {
    const base = { id: "git-hooks" as const, title: "Git hooks (core.hooksPath)", who: "jawan" as const };
    const hooksDir = join(paths.root(), ".githooks");
    if (!existsSync(hooksDir) || !statSync(hooksDir).isDirectory())
        return { ...base, status: "done", detail: "this checkout has no .githooks; nothing to install", fix: "" };
    const current = probe.hooksPath();
    return current === ".githooks"
        ? { ...base, status: "done", detail: "core.hooksPath = .githooks", fix: "" }
        : {
              ...base,
              status: "missing",
              detail: current === null ? "core.hooksPath unset" : `core.hooksPath = ${current}`,
              fix: "git config core.hooksPath .githooks (from toli's root; same as `bun run hooks`)",
          };
}

function fleetItem(): SetupItem {
    const base = { id: "fleet" as const, title: "Fleet: other machines / coordinator", who: "user" as const };
    const fleetFix =
        "Question: is toli also cloned on other machines? Add each one to config/fleet.json as {name, ssh, root} (skill toli-sync)";
    let machine: Machine;
    try {
        machine = loadMachine();
    } catch {
        return { ...base, status: "optional", detail: "set up the machine first", fix: fleetFix };
    }
    if (machine.role === "worker")
        return machine.coordinator
            ? {
                  ...base,
                  status: "done",
                  detail: `worker of ${machine.coordinator.ssh}:${machine.coordinator.root}`,
                  fix: "",
              }
            : {
                  ...base,
                  status: "missing",
                  detail: "a worker without a coordinator",
                  fix: "Question: which ssh host and toli path is the coordinator? Then: bin/toli init --name <machine> --role worker --coordinator-ssh <host> --coordinator-root <path>",
              };
    const others = loadFleet().machines.filter((entry) => entry.name !== machine.name);
    return others.length > 0
        ? { ...base, status: "done", detail: `fleet: ${others.map((entry) => entry.name).join(", ")}`, fix: "" }
        : { ...base, status: "optional", detail: "single machine (no others in config/fleet.json)", fix: fleetFix };
}

const PROJECT_NAMES_SHOWN = 3;

function projectItem(): SetupItem {
    const base = { id: "project" as const, title: "At least one project registered", who: "user" as const };
    const projects = loadProjects();
    return projects.length > 0
        ? {
              ...base,
              status: "done",
              detail: `${projects.length} registered: ${projects
                  .slice(0, PROJECT_NAMES_SHOWN)
                  .map((project) => project.name)
                  .join(", ")}${projects.length > PROJECT_NAMES_SHOWN ? ", ..." : ""}`,
              fix: "",
          }
        : {
              ...base,
              status: "missing",
              detail: "data/projects.json lists no project",
              fix: "Question: which repository should toli work on first (name and git URL)? Then: /add-project <name> <git-url> (skill toli-projects)",
          };
}

const LEAD_INSTALL_FIX =
    "bin/toli lead install (on macOS from a Terminal in the user's login session; on Linux the user service needs `loginctl enable-linger`; docs/sardars.md)";

function leadServiceItem(probe: SetupProbe): SetupItem {
    const base = { id: "lead-service" as const, title: "Lead service (bin/toli lead run)", who: "jawan" as const };
    const lead = probe.leadService();
    if (lead.installed && lead.running) return { ...base, status: "done", detail: lead.detail, fix: "" };
    const state = lead.installed ? "installed but not running" : "not installed";
    return { ...base, status: "missing", detail: `${state} (${lead.detail})`, fix: LEAD_INSTALL_FIX };
}

function peerIdentityItem(): SetupItem {
    const base = {
        id: "peer-identity" as const,
        title: "Peer identity (config/peer/), for talking to other machines over HTTPS",
        who: "lead-command" as const,
    };
    return hasIdentity()
        ? { ...base, status: "done", detail: "config/peer/ holds this install's keys and certificate", fix: "" }
        : { ...base, status: "missing", detail: "no peer identity yet", fix: "bin/toli peer init" };
}

function netbirdItem(probe: SetupProbe): SetupItem {
    const base = { id: "netbird" as const, title: "NetBird login (the office network)", who: "user" as const };
    const netbird = probe.netbird();
    if (netbird.state === "connected") return { ...base, status: "done", detail: netbird.detail, fix: "" };
    if (netbird.state === "absent")
        return {
            ...base,
            status: "optional",
            detail: `${netbird.detail}: machines are reached over ssh or a pairing instead`,
            fix: "Question: is this machine on the office NetBird network? If so, a jawan installs the NetBird client and the user signs in with `netbird up` (docs/peers.md)",
        };
    return {
        ...base,
        status: "missing",
        detail: netbird.detail,
        fix: "log in yourself: netbird up (opens a browser to sign in the first time); then bin/toli peer add <host> pairs with a machine on the network (docs/peers.md)",
    };
}

function guarded(id: SetupItemId, title: string, build: () => SetupItem): SetupItem {
    try {
        return build();
    } catch (error) {
        return {
            id,
            title,
            status: "missing",
            who: "jawan",
            detail: `check failed: ${message(error)}`,
            fix: "bin/toli doctor",
        };
    }
}

/** Every install-level setup item, in the order setup should close them. */
export function setupChecklist(probe: SetupProbe = liveProbe()): SetupItem[] {
    return [
        guarded("tools", "Bun and git", () => toolsItem(probe)),
        guarded("machine", "Machine config", machineItem),
        guarded("persona", "Persona names", personaItem),
        guarded("first-name", "Your first name", firstNameItem),
        guarded("harness-sync", "Harness shims in sync", harnessSyncItem),
        guarded("harness-cli", "A harness CLI installed and logged in", () => harnessCliItem(probe)),
        guarded("scheduler", "Scheduler tick", () => schedulerItem(probe)),
        guarded("lead-service", "Lead service", () => leadServiceItem(probe)),
        guarded("local", "Private helpers dir", localItem),
        guarded("git-hooks", "Git hooks", () => gitHooksItem(probe)),
        guarded("fleet", "Fleet", fleetItem),
        guarded("peer-identity", "Peer identity", peerIdentityItem),
        guarded("netbird", "NetBird login", () => netbirdItem(probe)),
        guarded("project", "First project", projectItem),
    ];
}

export function pendingIds(items: SetupItem[]): SetupItemId[] {
    return items
        .filter((item) => item.status === "missing")
        .map((item) => item.id)
        .sort();
}
