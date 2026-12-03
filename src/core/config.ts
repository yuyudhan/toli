import { existsSync } from "node:fs";
import type { HarnessConfig } from "../harness/harness.ts";
import { paths } from "./paths.ts";
import { sshSharingArgs, sshSharingArgsAsync } from "./ssh.ts";
import { readJson, shellQuote, ToliError } from "./util.ts";

export type Role = "coordinator" | "worker";

/** Optional per-machine thresholds for `bin/toli resources`; any field left out uses its default. */
export type CapacityConfig = {
    maxRuns?: number;
    maxLoadPerCpu?: number;
    minMemAvailableMB?: number;
    /**
     * Free disk (GB) the disk keeper holds: below it, rebuildable build output goes (src/fleet/disk.ts; default 60).
     * Capped at 15% of the volume's size.
     */
    diskKeepGB?: number;
    /**
     * Whether toli frees disk on its own (src/fleet/disk.ts; default true): before every jawan start, in the minute
     * tick and in its fallback sweep. false: toli deletes nothing by itself and only alerts the inbox when free disk
     * runs low (src/fleet/disk-alert.ts); `bin/toli disk keep` by hand still deletes.
     */
    diskKeep?: boolean;
    /**
     * Minutes without use after which the disk keeper deletes an artifact out of a cargo target nothing uses: its
     * sweep before any whole target goes, and its fallback sweep (src/fleet/stale-sweep.ts; default 180).
     */
    diskSweepStaleMinutes?: number;
    /** Minutes unused before the keeper sweeps an artifact from a target a live build holds (live-sweep.ts; 1440). */
    diskLiveSweepMinutes?: number;
    /**
     * Cap (GB) the disk keeper trims sccache's local cache to while free disk is under its floor, when that is under
     * sccache's own cap (src/fleet/disk-caches.ts; default 10).
     */
    sccacheCapGB?: number;
    /**
     * Extra build tools (beside cargo, rustc, just, ...) whose process keeps a target in use for the disk keeper,
     * e.g. a project's build queue: each entry is a program name (`my-queue`, also matching `my-queue.ts`) or words
     * the command line holds in a row (`my-tool queue`) (src/fleet/disk-scan.ts; default none).
     */
    diskBuildTools?: string[];
    /**
     * Cache names: a Docker volume whose name is one, or ends in `_<name>` (case-insensitive), is a build cache; one
     * no container mounts goes before any checkout's build folder (src/fleet/cache-volumes.ts; default target,
     * node_modules, cargo_target, cargo_registry, cargo_git). A name that looks like data never counts.
     */
    diskCacheVolumes?: string[];
    /**
     * Parallel compile jobs per cargo run (`CARGO_BUILD_JOBS` inside a build slot and for jawans, mirrored in
     * ~/.cargo/config.toml; default the cores split evenly over the build slots).
     */
    cargoJobs?: number;
    /** Heavy cargo builds that may run at once; the rest wait for a slot (src/fleet/build-slots.ts; default cpus / 6). */
    buildSlots?: number;
    /**
     * Memory cap, in MB, of each heavy build's own systemd user scope on Linux (`MemoryMax`, src/fleet/build-slots.ts;
     * default each build's min(58% of RAM, max(RAM - 6144, RAM / 2)); 0: no cap, still its own scope). A project's
     * larger `project set --build-memory` need raises it for that project's builds (src/fleet/build-memory.ts).
     */
    buildMemoryMax?: number;
    /**
     * Resumes of the same session per run chain when a jawan run stalls or hits an explicit `--max-time` without a
     * report (default 3; 0 turns resuming off).
     */
    autoResume?: number;
    /**
     * Minutes a jawan run may show no progress (no output, session activity, file change or CPU use) before toli
     * stops and resumes it; runs have no wall-clock limit unless given `--max-time` (src/jawans/progress.ts; default 30).
     */
    stallMinutes?: number;
    /**
     * Minutes a gate (`bin/toli gate run`) may go without progress (new log output, a checkout change or CPU use in
     * its process tree) before it is stopped as stalled; a gate that keeps working has no time limit
     * (src/forge/gate.ts; default 30).
     */
    gateStallMinutes?: number;
    /**
     * Seconds each of a project's commit hooks (pre-commit, commit-msg) may run under `bin/toli commit` before it is
     * stopped and the commit refused, or "none" for no limit; a project's own `project set --hook-timeout` wins
     * (src/projects/commit-hooks.ts; default 300).
     */
    commitHookTimeoutSeconds?: number | "none";
};

/** Retention for `bin/toli prune`, in days unless named otherwise; any field left out uses its default. */
export type RetentionConfig = {
    jobResultsDays?: number;
    jobResultsKeep?: number;
    tasksDays?: number;
    logsDays?: number;
    inboxDays?: number;
};

/** config/machine.json `peer` (see Machine.peer). */
export type PeerSettings = {
    /**
     * The most a machine introduced here may do (src/peer/introduce.ts, docs/peers.md "Introducing a machine"; default
     * all five permissions): an introduction's grants are cut to it. `bin/toli peer set --introducer-cap`.
     */
    introducerCap?: string[];
    /**
     * IPv4 CIDRs of the office network (default NetBird's 100.64.0.0/10): a toli that reaches this one from one of
     * them pairs on first contact, with no code (src/peer/pair.ts, docs/peers.md "Talking on the office network").
     * Empty: every pairing needs a code. `bin/toli peer set --open-networks`.
     */
    openNetworks?: string[];
    /**
     * The most bytes (title and body of each message) one paired peer may add here per UTC day (default 200 MB):
     * past it, its messages are refused and the lead gets one alert (src/peer/inbox-quota.ts).
     */
    inboxBytesPerDay?: number;
    port?: number;
    bind?: "private" | string[];
    interfaces?: string[];
    listen?: boolean;
    sshFallback?: boolean;
    codeTtlMinutes?: number;
};

export type Machine = {
    name: string;
    role: Role;
    coordinator?: { ssh: string; root: string };
    capacity?: CapacityConfig;
    /** Token budget for the always-loaded memory files (data/preferences.md + data/learnings.md). */
    memoryBudgetTokens?: number;
    retention?: RetentionConfig;
    /** Which harness runs jawans (`bin/toli spawn`): default, per-work-type overrides, models. See docs/harnesses.md. */
    harness?: HarnessConfig;
    /** Defaults for new projects; `workspace` is the branching/worktree strategy, validated in src/projects/strategy.ts. */
    defaults?: { workspace?: string };
    /** The Needs-you queue (`bin/toli needs`): a hold unanswered for `staleDays` (default 7) is re-surfaced once. */
    needs?: { staleDays?: number };
    /**
     * Oversight of work nobody is doing (src/records/stale.ts): an active task whose recorded run ended
     * `staleTaskMinutes` ago (default 15) is raised to the lead; the coordinator's tick runs `bin/toli fleet check
     * --wake` every `fleetCheckMinutes` (default 60) to name idle machines and such tasks, away mode included. A
     * machine with waiting work and no agent activity for `idleMachineMinutes` (default 30) has its stopped jawans
     * re-dispatched and, with no live lead session, alerts the coordinator (src/records/idle-machine.ts). The landing
     * guard (src/fleet/landing.ts) in the same check: `landingGraceHours` (default 4), `landingStuckHours` (12),
     * `localOnlyHours` (2), `landingActionsPerRun` (10) and `landingBranches`, the remote branch patterns it scans.
     */
    oversight?: {
        staleTaskMinutes?: number;
        fleetCheckMinutes?: number;
        idleMachineMinutes?: number;
        landingGraceHours?: number;
        landingStuckHours?: number;
        localOnlyHours?: number;
        landingActionsPerRun?: number;
        landingBranches?: string[];
    };
    /**
     * This machine's lead service (src/fleet/lead.ts, docs/sardars.md): every `balanceMinutes` (default 30) it compares
     * queue depths across the fleet and offers or asks for work when the gap is at least `balanceGap` (default 3).
     * `dispatch` (src/fleet/dispatch.ts): "spawn" (default) or "subagents", where only the interactive Sardar's
     * subagents run jawans and a headless lead turn starts none. `idleSessionMinutes` (default 60,
     * src/fleet/idle-session.ts): a live interactive session that has left a wake unread this long is flagged by the
     * digest and doctor and no longer holds back due jobs; it keeps the inbox, so no headless lead turn runs beside it.
     * `silentSessionMinutes` (default 20, same file): a live interactive session that has taken no wake for this long
     * (its extension stopped fetching them) is shown by `lead status` and alerted to the coordinator once per episode.
     * `sessionMemoryGB` (default 8, src/fleet/session-memory.ts): a live interactive session whose resident memory
     * passes this is told once, by an inbox item to this machine's lead, to stow and restart; toli never stops it.
     * `hideSardarChatter` (default true, src/records/wake.ts, docs/sardars.md "Hide Sardar chatter"): the `[toli wake]`
     * shows one line per new item instead of every body; false shows the bodies. `declines` (src/fleet/declines.ts,
     * `bin/toli lead decline <p>`): the projects this machine takes no work of; pick and offers pass it over for them.
     * `rail` (src/fleet/rail.ts, `bin/toli lead rail on [--project <p>]...`): this machine is a release rail, for every
     * project (true) or the listed ones; pick, the balancing offers and delegate's next-machine hint give it no builds
     * or verifies of them.
     */
    lead?: {
        balanceMinutes?: number;
        balanceGap?: number;
        dispatch?: string;
        idleSessionMinutes?: number;
        silentSessionMinutes?: number;
        sessionMemoryGB?: number;
        hideSardarChatter?: boolean;
        declines?: string[];
        rail?: boolean | string[];
    };
    /**
     * Peer messaging over HTTPS (src/peer/, docs/peers.md): the listener's `port` (default 47123), `bind` ("private",
     * the default: the private-range addresses of the VPN and LAN interfaces, never a container or VM bridge; or a
     * list of addresses), `interfaces` (names the "private" bind includes even when it would leave them out, such as
     * `br-3f2a9c` or `utun4`), `listen` (default true; false: no listener, this machine pulls from its peers instead),
     * `sshFallback` (default true; false: a paired peer gets nothing over ssh, HTTP only) and `codeTtlMinutes`
     * (default 10: how long a pairing code `peer accept` mints here works; TOLI_PEER_CODE_TTL_MS in the listener's
     * env wins, src/peer/pair.ts).
     */
    peer?: PeerSettings;
    /**
     * false: this machine takes no inbound ssh, so its tick pulls its messages (src/jobs/pull.ts), the same as
     * `inbound: false` on its own entry in config/fleet.json; either one is enough. Set by `bin/toli init --inbound
     * off`; each pull carries it to the machine pulled from (docs/fleet.md "Machines that take no inbound ssh").
     */
    inbound?: boolean;
    /**
     * false: nobody sits at this worker, so no question is ever asked in its own sessions (docs/sardars.md "Machines
     * nobody sits at"): each hold goes to the coordinator at once and its user answers there. Set by `bin/toli init
     * --attended off`; absent (the default) means someone may answer here.
     */
    attended?: boolean;
    /**
     * The browsers toli's harness sessions start (src/jawans/env.ts `fakeMediaEnv`, docs/harnesses.md "Browsers use
     * fake media"): `fakeVideoFile` is a `.y4m` or `.mjpeg` file Chrome's fake camera plays (absolute, or relative to
     * the toli root; default none: Chrome's built-in test pattern). `TOLI_FAKE_VIDEO_FILE` in the environment wins.
     */
    browser?: { fakeVideoFile?: string };
    /**
     * The low-battery alert (src/fleet/battery.ts, docs/fleet.md "Low battery"): a machine others depend on (the
     * coordinator, or one with `serves` set, naming what goes through it, such as "every machine's AI goes through
     * it" for an auth broker) that runs on battery under `alertPercent` (default 30) alerts the inbox every 15 minutes.
     */
    battery?: { alertPercent?: number; serves?: string };
    /**
     * `bin/toli fleet reboot` (src/fleet/drain.ts, docs/fleet.md "Rebooting the fleet"): the shell command each machine
     * runs to reboot (default `sudo -n shutdown -r now`) and how long `--drain` waits for running gates and push checks
     * (default 30 minutes).
     */
    reboot?: { command?: string; drainWaitMinutes?: number };
    /**
     * The minute tick (src/jobs/tick.ts, docs/jobs.md): doctor fails, and `upgrade` and `setup status` warn, when the
     * scheduler last started one more than `staleMinutes` ago (default 10, src/setup/service-health.ts).
     */
    tick?: { staleMinutes?: number };
};

/** Optional settings from config/machine.json, readable before `init` (every field may be absent). */
export function machineSettings(): Partial<Machine> {
    return readJson<Partial<Machine>>(paths.machine(), {});
}

export type FleetMachine = {
    name: string;
    ssh: string;
    root: string;
    /**
     * false: no other machine ever ssh-es into this one (docs/fleet.md "Machines that take no inbound ssh"). What the
     * others would send it waits in their outbox, and its minute tick pulls it from them (src/jobs/pull.ts). Set on the
     * coordinator's list; workers get it with the list.
     */
    inbound?: boolean;
};

export type Fleet = { machines: FleetMachine[] };

export function hasMachine(): boolean {
    return existsSync(paths.machine());
}

export function loadMachine(): Machine {
    if (!hasMachine())
        throw new ToliError(
            "config/machine.json missing: run `bin/toli init --name <machine> --role coordinator|worker`",
        );
    const machine = readJson<Machine>(paths.machine(), { name: "", role: "coordinator" });
    if (!machine.name) throw new ToliError("config/machine.json has no name");
    return machine;
}

export function loadFleet(): Fleet {
    const fleet = readJson<Fleet>(paths.fleet(), { machines: [] });
    return { machines: Array.isArray(fleet.machines) ? fleet.machines : [] };
}

/**
 * The fleet machine named `name`, else a paired peer of that name that is not in the fleet list: it is reached over
 * HTTPS only (no ssh name, `inbound: false`), and pulls when HTTPS cannot reach it (docs/peers.md).
 */
export function fleetMachine(name: string): FleetMachine {
    const machine = loadFleet().machines.find((entry) => entry.name === name);
    if (machine !== undefined) return machine;
    const peers = readJson<{ peers?: Array<{ name: string; status: string }> }>(paths.peers(), {}).peers ?? [];
    if (peers.some((peer) => peer.name === name && peer.status === "active"))
        return { name, ssh: "", root: "", inbound: false };
    throw new ToliError(`machine "${name}" is not in config/fleet.json and is not a paired peer`);
}

/** Fleet machines other than this one. */
export function otherFleetMachines(): FleetMachine[] {
    const self = hasMachine() ? loadMachine().name : "";
    return loadFleet().machines.filter((entry) => entry.name !== self);
}

/**
 * This worker's coordinator by its fleet name, found from `coordinator.ssh`/`root`: the fleet entry with that ssh
 * name, else the one named so, else the only one with that root. Null on a coordinator, or when the list has no match.
 */
export function coordinatorName(machine: Machine = loadMachine()): string | null {
    const coordinator = machine.role === "worker" ? machine.coordinator : undefined;
    if (coordinator === undefined) return null;
    const machines = loadFleet().machines.filter((entry) => entry.name !== machine.name);
    const rooted = machines.filter((entry) => entry.root === coordinator.root);
    const found =
        machines.find((entry) => entry.ssh === coordinator.ssh) ??
        machines.find((entry) => entry.name === coordinator.ssh) ??
        (rooted.length === 1 ? rooted[0] : undefined);
    return found?.name ?? null;
}

/**
 * Where a worker's untargeted outbox items (job results, alerts) go: its coordinator `{ssh, root}`, with its fleet name
 * when the list has it, so a coordinator that is a paired peer gets them over that link. Undefined on a coordinator.
 */
export function coordinatorTarget(machine: Machine): { name?: string; ssh: string; root: string } | undefined {
    if (machine.role !== "worker" || machine.coordinator === undefined) return undefined;
    const name = coordinatorName(machine);
    return name === null ? machine.coordinator : { ...machine.coordinator, name };
}

/**
 * The coordinator an unattended worker (`attended: false`) sends every question to, by its fleet name; null when this
 * machine may have someone at it, has no config yet, or its coordinator is not in the fleet list.
 */
export function questionsGoTo(): string | null {
    if (!hasMachine()) return null;
    const machine = loadMachine();
    return machine.attended === false ? coordinatorName(machine) : null;
}

/** Whether a fleet machine takes no inbound ssh (`inbound: false`): nothing ssh-es into it, it pulls instead. */
export function inboundOff(machine: FleetMachine): boolean {
    return machine.inbound === false;
}

/**
 * Whether this machine takes no inbound ssh, so its tick pulls: `inbound: false` in its config/machine.json, or on its
 * own entry in config/fleet.json (the coordinator's flag, which reaches it only with the list).
 */
export function pullsItsMessages(): boolean {
    const machine = loadMachine();
    if (machine.inbound === false) return true;
    const entry = loadFleet().machines.find((candidate) => candidate.name === machine.name);
    return entry !== undefined && inboundOff(entry);
}

/**
 * Whether this machine tells its paired peers to push nothing to it (`inbound: false` in their config/peers.json):
 * only its own `--inbound off`. The fleet list's flag says nobody ssh-es in; its HTTPS listener may still take every
 * push, and marking it pull-only there left its messages waiting on its pull for hours (T2775).
 */
export function configuredPullOnly(): boolean {
    return loadMachine().inbound === false;
}

/** Why a call does not ssh into `machine`: the line callers show in place of an ssh error. */
export function inboundOffText(machine: FleetMachine): string {
    return `${machine.name} takes no inbound ssh (inbound: false in config/fleet.json); it pulls what is queued for it`;
}

/** The fleet machine reached by ssh name `host` that takes no inbound ssh, if any (a worker's coordinator included). */
export function inboundOffHost(host: string): FleetMachine | undefined {
    return loadFleet().machines.find((entry) => inboundOff(entry) && entry.ssh === host);
}

/**
 * ssh argv prefix: batch mode (never prompts) with a bounded connect timeout, sharing one connection per host
 * across calls (src/core/ssh.ts). Refuses a host that takes no inbound ssh: callers check `inboundOff` first, so this
 * only stops a call that forgot to.
 */
export function sshArgs(host: string, connectTimeoutSeconds = 15): string[] {
    refuseInboundOff(host);
    return sshArgv(host, connectTimeoutSeconds, sshSharingArgs(host));
}

/** sshArgs without blocking, so the connection checks for several hosts run at once (src/jobs/pull.ts). */
export async function sshArgsAsync(host: string, connectTimeoutSeconds = 15): Promise<string[]> {
    refuseInboundOff(host);
    return sshArgv(host, connectTimeoutSeconds, await sshSharingArgsAsync(host));
}

function refuseInboundOff(host: string): void {
    const blocked = inboundOffHost(host);
    if (blocked !== undefined) throw new ToliError(inboundOffText(blocked));
}

function sshArgv(host: string, connectTimeoutSeconds: number, sharing: string[]): string[] {
    return ["ssh", ...sharing, "-o", "BatchMode=yes", "-o", `ConnectTimeout=${connectTimeoutSeconds}`, host];
}

// ssh runs the remote command in a non-interactive shell that skips the login profile, so Homebrew and Bun's
// install directories are often missing from PATH there. bin/toli finds bun at those paths itself; the commands it
// runs (git, gh, omp) need them on PATH too.
const REMOTE_PATH = 'PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"';

/** Remote shell command that runs `command` (already shell-quoted) from `root`, with Homebrew and Bun on PATH. */
export function remoteShellCommand(root: string, command: string): string {
    return `export ${REMOTE_PATH} && cd ${shellQuote(root)} && ${command}`;
}

/**
 * Remote shell command that runs `bin/toli <command>` from `root`, with `env` set for it; `command` must already be
 * shell-quoted.
 */
export function remoteToliCommand(root: string, command: string, env: Record<string, string> = {}): string {
    const assignments = Object.entries(env).map(([name, value]) => `${name}=${shellQuote(value)} `);
    return remoteShellCommand(root, `${assignments.join("")}bin/toli ${command}`);
}
