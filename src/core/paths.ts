import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** The directory holding this code's bin/toli and src/: the working tree, or an installed runtime snapshot. */
const CODE_ROOT = resolve(import.meta.dir, "..", "..");

/** Written into each installed runtime snapshot (src/release/runtime.ts): `{checkout, commit, syncedAt}`. */
export const RUNTIME_MARKER = ".toli-runtime.json";

let servedCheckout: string | null | undefined;

/** The checkout an installed runtime serves (from its marker), or null when this code runs from a checkout. */
function runtimeCheckout(): string | null {
    if (servedCheckout !== undefined) return servedCheckout;
    servedCheckout = null;
    const marker = join(CODE_ROOT, RUNTIME_MARKER);
    if (existsSync(marker)) {
        const parsed: unknown = JSON.parse(readFileSync(marker, "utf8"));
        const checkout = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "checkout") : undefined;
        if (typeof checkout === "string") servedCheckout = checkout;
    }
    return servedCheckout;
}

/** Where this process's code runs from (see CODE_ROOT); never the data root. */
export function codeRoot(): string {
    return CODE_ROOT;
}

/**
 * The repo root: the checkout holding bin/toli, config/, data/ and state/ (resolved from this file, never cwd). Code
 * running from an installed runtime serves the checkout its marker names; `TOLI_ROOT` overrides both for tests.
 */
export function repoRoot(): string {
    const override = process.env.TOLI_ROOT;
    return override ? resolve(override) : (runtimeCheckout() ?? CODE_ROOT);
}

export const paths = {
    root: () => repoRoot(),
    toliBin: () => join(repoRoot(), "bin", "toli"),
    /**
     * The CLI for subprocesses of the running code: from an installed runtime, the launcher of the checkout it serves,
     * which runs the active snapshot (never this one by path: a later sync may prune it, T4629); else this working
     * tree's own (not toliBin(): TOLI_ROOT may point the data elsewhere, as in tests).
     */
    codeBin: () => join(runtimeCheckout() ?? CODE_ROOT, "bin", "toli"),
    /** toli's Chrome wrapper: every harness browser's executable, with fake camera and microphone (src/jawans/env.ts). */
    chromeWrapper: () => join(repoRoot(), "bin", "chrome-fake-media"),
    /** The active installed runtime snapshot of a checkout (one line, read by bin/toli; src/release/runtime.ts). */
    runtimePointer: (checkout: string = repoRoot()) => join(checkout, "state", "runtime"),
    machine: () => join(repoRoot(), "config", "machine.json"),
    fleet: () => join(repoRoot(), "config", "fleet.json"),
    jobsConfig: () => join(repoRoot(), "config", "jobs.json"),
    /** Optional persona names (user title, lead, worker); see src/core/persona.ts. */
    persona: () => join(repoRoot(), "config", "persona.json"),
    /** The update check's settings (`bin/toli update off|on|snooze`); see src/release/update-check.ts. */
    updatesConfig: () => join(repoRoot(), "config", "updates.json"),
    projects: () => join(repoRoot(), "data", "projects.json"),
    backlog: () => join(repoRoot(), "data", "backlog.json"),
    /** Jira keys a release rail recorded as built, bundled, verified or released (src/fleet/ledger.ts). */
    ledger: () => join(repoRoot(), "data", "ledger.json"),
    projectDir: (name: string) => join(repoRoot(), "projects", name),
    /** Per-task git worktrees of worktree-per-task projects: projects/.worktrees/<project>/<T-id>. */
    worktreesDir: (project: string) => join(repoRoot(), "projects", ".worktrees", project),
    taskWorktree: (project: string, taskId: string) => join(repoRoot(), "projects", ".worktrees", project, taskId),
    /** The user's standing preferences and decisions (pinned memory). */
    preferences: () => join(repoRoot(), "data", "preferences.md"),
    learnings: () => join(repoRoot(), "data", "learnings.md"),
    /** data/projects/: one directory per project (notes, briefs, reports, runs, decisions). */
    projectsDataDir: () => join(repoRoot(), "data", "projects"),
    projectDataDir: (project: string) => join(repoRoot(), "data", "projects", project),
    /** Per-project facts (stack, commands, URLs, proof, gotchas); fed into every brief for the project. */
    projectNotes: (project: string) => join(repoRoot(), "data", "projects", project, "notes.md"),
    /** Each dispatched brief for the project, one file per brief. */
    projectBriefsDir: (project: string) => join(repoRoot(), "data", "projects", project, "briefs"),
    /** Scout and task reports for the project, e.g. `T<n>.md`. */
    projectReportsDir: (project: string) => join(repoRoot(), "data", "projects", project, "reports"),
    projectReport: (project: string, taskId: string) =>
        join(repoRoot(), "data", "projects", project, "reports", `${taskId}.md`),
    /** Jawan and remote run outputs for the project. */
    projectRunsDir: (project: string) => join(repoRoot(), "data", "projects", project, "runs"),
    /** Held questions and the user's answers for the project. */
    projectDecisions: (project: string) => join(repoRoot(), "data", "projects", project, "decisions.md"),
    /** Cold storage for archived memory entries and old tasks; never loaded into a session. */
    archive: (file: string) => join(repoRoot(), "data", "archive", file),
    /** Toli-wide reports (not about one project); per-project reports live in projectReportsDir. */
    reportsDir: () => join(repoRoot(), "data", "reports"),
    jobResultsDir: (name?: string) =>
        name === undefined ? join(repoRoot(), "data", "jobs") : join(repoRoot(), "data", "jobs", name),
    inboxDir: () => join(repoRoot(), "data", "inbox"),
    /** Remote run outputs with no project; project runs go to projectRunsDir. */
    remoteDir: () => join(repoRoot(), "data", "remote"),
    session: () => join(repoRoot(), "state", "session.json"),
    /** One JSON line per push this machine's clones made, including pushes run here for another machine. */
    pushLog: () => join(repoRoot(), "data", "pushes.jsonl"),
    jobsState: () => join(repoRoot(), "state", "jobs.json"),
    /** Provider limits with a named reset that pause scheduled jobs on their model (src/jobs/limit-pause.ts). */
    jobLimits: () => join(repoRoot(), "state", "job-limits.json"),
    /** The models each harness reported it can run here (`bin/toli models check`, src/harness/model-catalog.ts). */
    modelCatalog: () => join(repoRoot(), "state", "model-catalog.json"),
    acks: () => join(repoRoot(), "state", "acks.json"),
    pruneState: () => join(repoRoot(), "state", "prune.json"),
    /** The weekly prune report's full dry-run list, kept here; the posted summary names it (src/records/prune.ts). */
    pruneDryRun: () => join(repoRoot(), "state", "prune-dry-run.txt"),
    /** The setup steps the user was last told about (or snoozed), so session start says it once. */
    setupShown: () => join(repoRoot(), "state", "setup-shown.json"),
    /** The update check's last result and the versions the user was told about (src/release/update-check.ts). */
    updateCheck: () => join(repoRoot(), "state", "update-check.json"),
    updateCheckLog: () => join(repoRoot(), "logs", "update-check.log"),
    /** Every change to config/machine.json `capacity`: who, what and why (src/fleet/capacity-log.ts). */
    capacityLog: () => join(repoRoot(), "logs", "capacity.log"),
    /** The `capacity` the capacity log last recorded, so the tick spots an edit made outside toli. */
    capacitySeen: () => join(repoRoot(), "state", "capacity-seen.json"),
    /** Which stale active tasks the tick already posted, per ended run (src/records/stale.ts). */
    staleTasksState: () => join(repoRoot(), "state", "stale-tasks.json"),
    /** The tasks the tick re-dispatched once after their jawan died (src/records/redispatch.ts). */
    redispatchState: () => join(repoRoot(), "state", "redispatched.json"),
    /** Each project's last release catch-up: tag, sha, run, branches already handed to it (src/projects/catch-up.ts). */
    catchUpState: () => join(repoRoot(), "state", "catch-up.json"),
    catchUpLog: () => join(repoRoot(), "logs", "catch-up.log"),
    /** When the tick last started `bin/toli workspace prune` (src/projects/workspace-command.ts), and its output. */
    workspacePruneState: () => join(repoRoot(), "state", "workspace-prune.json"),
    workspacePruneLog: () => join(repoRoot(), "logs", "workspace-prune.log"),
    /** Questions for the user's word already held, by sender and question, and inbox items read (word-holds.ts). */
    wordHolds: () => join(repoRoot(), "state", "word-holds.json"),
    /** Every `talk` this machine sent, one JSON line each: a reply quoting a message answers it (word-holds.ts). */
    talkSent: () => join(repoRoot(), "state", "talk-sent.jsonl"),
    /** This worker's own holds raised to its coordinator, by task id, with the question raised (raise-holds.ts). */
    raisedHolds: () => join(repoRoot(), "state", "raised-holds.json"),
    /** Each open Needs-you question's stable Q<n> and the next number (src/records/needs-table.ts). */
    needsNumbers: () => join(repoRoot(), "state", "needs-numbers.json"),
    /** The idle spell the idle-machine watchdog last alerted about (src/records/idle-machine.ts). */
    idleMachineState: () => join(repoRoot(), "state", "idle-machine.json"),
    /** The silent-session episode the tick last alerted about (src/fleet/silent-alert.ts). */
    leadSilentAlert: () => join(repoRoot(), "state", "lead", "silent-alert.json"),
    /** The lead session the tick last told to stow and restart for its memory (src/fleet/session-memory.ts). */
    leadMemoryAlert: () => join(repoRoot(), "state", "lead", "memory-alert.json"),
    /** When the tick last started `bin/toli fleet check --wake` (src/fleet/oversight.ts). */
    fleetCheckState: () => join(repoRoot(), "state", "fleet-check.json"),
    fleetCheckLog: () => join(repoRoot(), "logs", "fleet-check.log"),
    /** The landing guard's offers, verify delegations and tells per tip, and each machine's last-known work. */
    landingState: () => join(repoRoot(), "data", "landing.json"),
    outboxDir: () => join(repoRoot(), "state", "outbox"),
    /** Items cancelled or refused by their peer, kept with the reason (src/jobs/outbox-admin.ts): nothing is dropped. */
    outboxCancelledDir: () => join(repoRoot(), "state", "outbox", "cancelled"),
    /** The "waiting to send" alerts already posted, per target and age threshold (src/jobs/outbox-admin.ts). */
    outboxAlerts: () => join(repoRoot(), "state", "outbox-alerts.json"),
    /** Per target, the failed delivery tries in a row and the last error, until one reaches it (outbox-retries.ts). */
    outboxRetries: () => join(repoRoot(), "state", "outbox-retries.json"),
    /** This installation's peer identity (src/peer/identity.ts): Ed25519 key, TLS certificate, mode 0600 secrets. */
    peerConfigDir: () => join(repoRoot(), "config", "peer"),
    /** Paired peers: public keys, pinned certificates, addresses and permissions (src/peer/store.ts). */
    peers: () => join(repoRoot(), "config", "peers.json"),
    /** Peer messaging state in state/peer/: requests, nonces, received ledgers, the listener's record and socket. */
    peerRequests: () => join(repoRoot(), "state", "peer", "requests.json"),
    peerOutgoing: () => join(repoRoot(), "state", "peer", "outgoing.json"),
    /** Introduction certificate ids applied here, kept 30 days so a replay is a duplicate (src/peer/introduce.ts). */
    peerIntroductions: () => join(repoRoot(), "state", "peer", "introductions.json"),
    /** On an introducer: what it introduced to whom, for `peer introduce --status` and `--sync`. */
    peerIntroduced: () => join(repoRoot(), "state", "peer", "introduced.json"),
    peerNonces: () => join(repoRoot(), "state", "peer", "nonces.json"),
    peerLimits: () => join(repoRoot(), "state", "peer", "limits.json"),
    peerReceived: (peer: string) => join(repoRoot(), "state", "peer", "received", `${peer}.json`),
    /** Per peer, the bytes its messages added here this UTC day and whether the lead was alerted (inbox-quota.ts). */
    peerInboxQuota: () => join(repoRoot(), "state", "peer", "inbox-quota.json"),
    peerListener: () => join(repoRoot(), "state", "peer", "listener.json"),
    peerControl: () => join(repoRoot(), "state", "peer", "control.sock"),
    /** Touched while a batch from a peer is applied, so the lead wakes once for the whole batch. */
    peerReceiving: () => join(repoRoot(), "state", "peer", "receiving"),
    /** One JSON line per delivery attempt, with its transport and time (`bin/toli peer stats`). */
    peerStats: () => join(repoRoot(), "state", "peer", "stats.jsonl"),
    /** Per peer and address, when it first failed its TLS handshake since it last answered (src/peer/addr-health.ts). */
    peerAddrFailures: () => join(repoRoot(), "state", "peer", "addr-failures.json"),
    /** When the tick last looked for paired peers that moved, and the impostors it already raised (addr-refresh.ts). */
    peerAddrRefresh: () => join(repoRoot(), "state", "peer", "addr-refresh.json"),
    /**
     * On a relay: items held for a peer that pulls them here (`held/<its fingerprint>/`) and its sealed receipts held
     * for their sender (`receipts/<its fingerprint>/`); on a sender, `sent.json`: what each relay last said it holds.
     */
    peerRelayDir: () => join(repoRoot(), "state", "peer", "relay"),
    /** Pairing, permission and revocation events with who did them and why; never a code. */
    peerLog: () => join(repoRoot(), "logs", "peer.log"),
    /**
     * On a machine that takes no inbound ssh (`inbound: false`, src/jobs/pull.ts): the items pulled from each machine
     * and applied here but not yet acknowledged there, one `<machine>.json` each, so a re-pulled item is applied once.
     */
    pulledDir: () => join(repoRoot(), "state", "pulled"),
    /** On a pulling machine: when its last pull fetched from any machine (`bin/toli doctor`'s `pull` line). */
    pullLast: () => join(repoRoot(), "state", "pull-last.json"),
    /** On a sender: when each pulling machine last asked here for its items (`bin/toli doctor`'s `outbox` line). */
    pullers: () => join(repoRoot(), "state", "pullers.json"),
    /** Fleet hosts the tick's ssh could not reach, with their backoff (src/jobs/reach.ts). */
    reachState: () => join(repoRoot(), "state", "reach.json"),
    /** Each fleet machine's last `resources` snapshot seen here, shown stale while it is unreachable (fleet-probe.ts). */
    fleetSeen: () => join(repoRoot(), "state", "fleet-seen.json"),
    /** Each release rail's silence already alerted: its last-heard time when posted (src/fleet/rail-silence.ts). */
    railSilence: () => join(repoRoot(), "state", "rail-silence.json"),
    /** Each paired peer's heartbeat row: up, degraded or down, since when, and why (src/peer/connectivity.ts). */
    fleetConnectivity: () => join(repoRoot(), "state", "fleet", "connectivity.json"),
    /** Reused ssh connections to fleet machines: the generated client config and one control socket per host. */
    sshDir: () => join(repoRoot(), "state", "ssh"),
    /** This machine's lead service (src/fleet/lead.ts): its conversation, turn state, pending wake, attach marker. */
    leadDir: () => join(repoRoot(), "state", "lead"),
    leadSessionsDir: () => join(repoRoot(), "state", "lead", "sessions"),
    leadState: () => join(repoRoot(), "state", "lead", "state.json"),
    leadPending: () => join(repoRoot(), "state", "lead", "pending.md"),
    leadAttach: () => join(repoRoot(), "state", "lead", "attach.json"),
    leadLog: () => join(repoRoot(), "logs", "lead.log"),
    /** Since when the tick posts outcomes of runs that ended without one (src/jawans/adopt.ts). */
    leadAdoptState: () => join(repoRoot(), "state", "lead", "adopt.json"),
    /** When the lead last compared fleet queues and what it offered or asked (src/fleet/queues.ts). */
    leadBalanceState: () => join(repoRoot(), "state", "lead", "balance.json"),
    /** The last copy of each other machine's own task list (`bin/toli task list --fleet`, src/records/fleet-tasks.ts). */
    fleetTasksDir: () => join(repoRoot(), "state", "fleet-tasks"),
    fleetTasksCopy: (machine: string) => join(repoRoot(), "state", "fleet-tasks", `${machine}.json`),
    /** `bin/toli lead full`: this machine takes no more work until then (src/fleet/full.ts). */
    leadFull: () => join(repoRoot(), "state", "lead", "full.json"),
    /** The last update seen from each delegated task (`delegation update`, src/records/delegation-sync.ts). */
    delegatesSeen: () => join(repoRoot(), "state", "delegates.json"),
    /** Learnings shared between leads, sent and received, with each lead's answer (`bin/toli share`, src/fleet/share.ts). */
    sharesDir: () => join(repoRoot(), "data", "shares"),
    runsDir: () => join(repoRoot(), "state", "runs"),
    runRecord: (runId: string) => join(repoRoot(), "state", "runs", `${runId}.json`),
    /** omp session dirs of headless scheduled job runs, watched for progress while they run. */
    jobSessionDir: (runId: string) => join(repoRoot(), "state", "job-sessions", runId),
    /** Index of spawned jawan runs (status/pid); project-less runs also keep their logs in state/jawans/<runId>/. */
    jawansDir: () => join(repoRoot(), "state", "jawans"),
    jawanRecord: (runId: string) => join(repoRoot(), "state", "jawans", `${runId}.json`),
    lock: (name: string) => join(repoRoot(), "state", `${name}.lock`),
    /** The model API host a jawan run last failed to reach, while it does not resolve (src/jawans/network.ts). */
    networkFault: () => join(repoRoot(), "state", "network-fault.json"),
    /** When jawan starts were held for a model API host that did not resolve, and when they were let go again. */
    networkLog: () => join(repoRoot(), "logs", "network.log"),
    /** omp's auth broker outage: failures in a row, the next try, and whether it was alerted (src/harness/broker.ts). */
    brokerOutage: () => join(repoRoot(), "state", "broker-down.json"),
    logsDir: () => join(repoRoot(), "logs"),
    tickLog: () => join(repoRoot(), "logs", "tick.log"),
    /** When the scheduler last started a tick, written first thing by each one (src/setup/service-health.ts). */
    tickLast: () => join(repoRoot(), "state", "tick-last.json"),
    /** The disk keeper's actions (src/fleet/disk.ts). */
    diskLog: () => join(repoRoot(), "logs", "disk.log"),
    /** A live pid here (first line; the rest is a free-text reason) tells the disk keeper not to delete right now. */
    diskKeepPause: () => join(repoRoot(), "state", "disk-keep.pause"),
    /** Why the disk keeper last did not run, so that reason reaches logs/disk.log once, not every minute. */
    diskKeepSkip: () => join(repoRoot(), "state", "disk-keep.skip"),
    /** The background keeper the tick last started, pid and start time, so a live one holds the next off (T2170). */
    diskKeepBackground: () => join(repoRoot(), "state", "disk-keep.background.json"),
    /** Build folders the disk keeper deleted lately, path -> ms, so one that grows back is not deleted every minute. */
    diskKeepDeleted: () => join(repoRoot(), "state", "disk-keep.deleted.json"),
    /** When the disk keeper last pruned Docker, with free disk then and what it reclaimed (src/fleet/docker-prune.ts). */
    diskDockerPrune: () => join(repoRoot(), "state", "disk-docker-prune.json"),
    /** Touched when the last low-disk alert went out with capacity.diskKeep false (src/fleet/disk-alert.ts). */
    diskAlertStamp: () => join(repoRoot(), "state", "disk-alert.stamp"),
    /** Set while the disk is under the emergency level with only build folders in use left: new jobs wait (disk-hold.ts). */
    diskHold: () => join(repoRoot(), "state", "disk-hold.json"),
    /** Set by `fleet drain pause` (a fleet reboot): new jobs wait until the reboot or `fleet drain resume` (dispatch-pause.ts). */
    dispatchPause: () => join(repoRoot(), "state", "dispatch-pause.json"),
    /** When the low-battery alert last went out in this spell on battery (src/fleet/battery.ts). */
    batteryAlert: () => join(repoRoot(), "state", "battery-alert.json"),
    /** One flock'd file per heavy-build slot, `<n>.lock` (src/fleet/build-slots.ts). */
    buildSlotsDir: () => join(repoRoot(), "state", "build-slots"),
    /** One record per running `bin/toli push` or gate runner, `<pid>.json`: the checkout it holds (src/forge/checkout-hold.ts). */
    checkoutHoldsDir: () => join(repoRoot(), "state", "checkout-holds"),
    /** The cargo shim jawans get first on PATH; it routes heavy cargo commands through a build slot. */
    buildShimsDir: () => join(repoRoot(), "bin", "shims"),
    /** One JSON line per build let outside the clones by TOLI_BUILD_PLACE_OVERRIDE (src/fleet/build-place.ts). */
    buildPlaceLog: () => join(repoRoot(), "logs", "build-place.log"),
    /** Gate records and logs of a project (`bin/toli gate`): state/gates/<project>/<tree>-<recipe hash>.{json,log}. */
    gatesDir: (project: string) => join(repoRoot(), "state", "gates", project),
    /** This installation's secret that seals a passed gate record, so only a gate run here can have written one. */
    gateKey: () => join(repoRoot(), "state", "gate-key"),
    /** Every gate skip, attach, start, stall and outcome (src/forge/gate.ts). */
    gatesLog: () => join(repoRoot(), "logs", "gates.log"),
    /** Private per-installation helpers, never committed: local/{scripts,hooks,helpers.json,README.md}. */
    localDir: () => join(repoRoot(), "local"),
    localScriptsDir: () => join(repoRoot(), "local", "scripts"),
    localHooksDir: () => join(repoRoot(), "local", "hooks"),
    helpersConfig: () => join(repoRoot(), "local", "helpers.json"),
    helperLog: (name: string) => join(repoRoot(), "logs", "helpers", `${name}.log`),
};
