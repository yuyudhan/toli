// `bin/toli init` (this machine's config/machine.json) and `bin/toli sync` (bring this checkout, or every fleet
// machine's, up to date). `remote` and `exec` live in src/fleet/remote.ts.
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Args } from "../core/args.ts";
import {
    hasMachine,
    inboundOff,
    inboundOffText,
    loadMachine,
    type Machine,
    machineSettings,
    otherFleetMachines,
    remoteToliCommand,
    sshArgs,
} from "../core/config.ts";
import { currentBranch, git } from "../core/git.ts";
import { paths } from "../core/paths.ts";
import { out, requireName, run, ToliError, warn, writeJsonAtomic } from "../core/util.ts";
import { runHook, seedLocal } from "../helpers/local.ts";
import { activeRuntime, syncRuntime } from "../release/runtime.ts";
import { upgradeCommand } from "../release/upgrade.ts";
import { recordCapacityChange } from "./capacity-log.ts";
import { measureVolume } from "./measure.ts";
import { capacityFor, diskKeepFloor } from "./resources.ts";

export function initCommand(argv: string[]): void {
    const args = new Args(argv, {
        values: ["name", "role", "coordinator-ssh", "coordinator-root", "inbound", "attended"],
    });
    args.maxPositional(0);
    const name = requireName("machine", args.str("name"));
    const role = args.str("role");
    if (role !== "coordinator" && role !== "worker") throw new ToliError("--role must be coordinator or worker");
    const coordinatorSsh = args.str("coordinator-ssh");
    const coordinatorRoot = args.str("coordinator-root");
    const inbound = args.str("inbound");
    if (inbound !== undefined && inbound !== "on" && inbound !== "off")
        throw new ToliError("--inbound must be on or off");
    const attended = args.str("attended");
    if (attended !== undefined && attended !== "on" && attended !== "off")
        throw new ToliError("--attended must be on or off");
    if (attended === "off" && role !== "worker")
        throw new ToliError(
            "--attended off applies to workers only: the coordinator is the machine the user talks to, where every question goes",
        );
    // Re-running init (e.g. setup resuming half-done) keeps every other setting: capacity, harness, retention.
    const fresh = !hasMachine();
    const machine: Machine = { ...machineSettings(), name, role };
    delete machine.coordinator;
    if (role === "worker") {
        if (!coordinatorSsh || !coordinatorRoot)
            throw new ToliError("a worker needs --coordinator-ssh <host> --coordinator-root <path>");
        machine.coordinator = { ssh: coordinatorSsh, root: coordinatorRoot };
    } else if (coordinatorSsh || coordinatorRoot) {
        throw new ToliError("--coordinator-ssh/--coordinator-root apply to workers only");
    }
    // off: no other machine can ssh in, so this one pulls its messages (src/jobs/pull.ts); on: the default.
    if (inbound === "off") machine.inbound = false;
    else if (inbound === "on") delete machine.inbound;
    // off: nobody sits at this worker, so its questions go to the coordinator (docs/sardars.md "Machines nobody sits
    // at"); on: the default. A coordinator never keeps the flag, as its questions have nowhere else to go.
    if (attended === "off") machine.attended = false;
    else if (attended === "on" || role !== "worker") delete machine.attended;
    for (const dir of ["config", "data", "state", "logs", "projects"])
        mkdirSync(join(paths.root(), dir), { recursive: true });
    const floor = fresh && machine.capacity?.diskKeepGB === undefined ? setupDiskFloor() : null;
    if (floor !== null) machine.capacity = { ...machine.capacity, diskKeepGB: floor.gb };
    writeJsonAtomic(paths.machine(), machine);
    if (floor !== null) {
        recordCapacityChange(
            [{ key: "diskKeepGB", from: null, to: floor.gb }],
            { ...machine.capacity },
            "bin/toli init",
            floor.why,
        );
    }
    if (!existsSync(paths.fleet())) writeJsonAtomic(paths.fleet(), { machines: [] });
    seedLocal();
    out(
        `initialized ${name} as ${role}${machine.coordinator ? ` (coordinator ${machine.coordinator.ssh}:${machine.coordinator.root})` : ""}${machine.inbound === false ? "; takes no inbound ssh, pulls its messages" : ""}${machine.attended === false ? "; nobody sits at it, its questions go to the coordinator" : ""}`,
    );
    if (floor !== null)
        out(
            `disk floor ${floor.gb} GB (capacity.diskKeepGB): ${floor.why}, so the disk keeper deletes build output only below it; raise it once space is freed: bin/toli capacity set diskKeepGB=<GB> --reason "<why>"`,
        );
    runHook("post-init");
}

/** Below the default floor, the setup floor is this share of the free disk, so the first tick deletes nothing. */
const SETUP_FLOOR_SHARE = 0.5;

/**
 * The disk floor for a new machine whose free disk is under the default floor (capped at 15% of the disk,
 * diskKeepFloor): half the free disk (GB, one decimal, rounded down; at least 1), with why. Null when free disk is at
 * or over the default floor, or cannot be read (the default stands).
 */
function setupDiskFloor(): { gb: number; why: string } | null {
    const volume = measureVolume(paths.root());
    if (typeof volume === "string") return null;
    const { floorGB } = diskKeepFloor(capacityFor({ name: "", role: "coordinator" }, 1).diskKeepGB, volume.totalGB);
    if (volume.freeGB >= floorGB) return null;
    const gb = Math.max(1, Math.floor(volume.freeGB * SETUP_FLOOR_SHARE * 10) / 10);
    return {
        gb,
        why: `free disk ${volume.freeGB.toFixed(1)} GB at setup is under the default floor ${floorGB.toFixed(1)} GB`,
    };
}

/**
 * Bring this checkout up to date. A development clone (on a branch) pulls fast-forward; a release install (detached
 * HEAD, at a vX.Y.Z tag) follows release tags, so it upgrades to the latest one instead (`bin/toli upgrade`).
 */
async function syncLocal(): Promise<number> {
    const root = paths.root();
    const name = loadMachine().name;
    if (currentBranch(root) === null) {
        out(`${name}: release install (detached HEAD): bin/toli upgrade`);
        return await upgradeCommand([]);
    }
    const dirty = git(root, ["status", "--porcelain", "--untracked-files=no"]);
    if (dirty.code !== 0) throw new ToliError(`git status failed in ${root}: ${dirty.stderr.trim()}`);
    if (dirty.stdout.trim() !== "")
        throw new ToliError(`refusing to sync: ${root} has uncommitted changes:\n${dirty.stdout.trimEnd()}`);
    const pull = git(root, ["pull", "--ff-only"]);
    if (pull.code !== 0)
        throw new ToliError(`git pull --ff-only failed (not a fast-forward?): ${(pull.stderr || pull.stdout).trim()}`);
    out(`${name}: ${pull.stdout.trim() || "up to date"}`);
    // The live session runs the installed runtime (src/release/runtime.ts): move it to the pulled code.
    if (activeRuntime(root) !== null) {
        try {
            out(`${name}: runtime ${syncRuntime(root).commit.slice(0, 12)}`);
        } catch (error) {
            warn(
                `toli: pulled, but the runtime stays on the previous commit: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    return 0;
}

export async function syncCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, { booleans: ["all"] });
    args.maxPositional(0);
    const local = await syncLocal();
    if (local !== 0 || !args.bool("all")) return local;
    let failures = 0;
    for (const machine of otherFleetMachines()) {
        if (inboundOff(machine)) {
            out(`${machine.name}: skipped: ${inboundOffText(machine)}; run bin/toli sync there`);
            continue;
        }
        // A release install's sync is an upgrade (fetch, migrate, harness sync, runtime snapshot): allow it time.
        const result = run([...sshArgs(machine.ssh, 15), remoteToliCommand(machine.root, "sync")], {
            timeoutMs: 300_000,
        });
        if (result.code === 0) {
            out(result.stdout.trimEnd() || `${machine.name}: synced`);
        } else {
            failures += 1;
            warn(`${machine.name}: sync failed (exit ${result.code}): ${(result.stderr || result.stdout).trim()}`);
        }
    }
    return failures === 0 ? 0 : 1;
}
