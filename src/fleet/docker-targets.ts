// Cargo-target Docker volumes (T879): a compose stack often builds its cargo `target/` into a named volume
// (`<project>_backend_cargo_target`) instead of a host folder, where the keeper's folder scan never sees it. Every
// keeper run under the floor lists each such volume (its name holds `cargo_target` or ends in `_target`, and never
// looks like data) with its size and who mounts it, the run's last line and the disk-full alert name the ones in use,
// and the low-disk alert lists them all. A volume a running, paused, restarting or just-created container mounts is
// in use and stays. An idle one (only stopped containers mount it, none a database's) that step 5 could not remove
// whole, because such a container holds more than build output (a bind mount of the sources, say), is emptied in
// place under the emergency level: a throwaway container deletes what the volume holds, the volume and its containers
// stay, so the stack starts as before and its next build fills the target again. One no container mounts goes whole
// in step 1 (cache-volumes.ts) or 5 (docker-volumes.ts). No docker, or a daemon this account cannot reach: nothing is
// listed and nothing said.
import { CARGO_TARGET_MARKERS } from "./cache-volumes.ts";
import type { InUse } from "./disk-hold.ts";
import { gb } from "./disk-state.ts";
import { dockerUnreachable } from "./docker-prune.ts";
import {
    ANONYMOUS,
    type BuildVolumeContext,
    DATA,
    DATA_IMAGE,
    type DockerApi,
    type DockerContainer,
    freeBuildVolumes,
    hostDocker,
    liveContainer,
    unavailableWith,
} from "./docker-volumes.ts";
import { keeperDocker, type UncheckedVolume } from "./throwaway-image.ts";

/**
 * The host's `docker` for one keeper run. Whether Docker answers at all is asked once (`reach`, also handed to the
 * prunes), since every `docker info` costs seconds on a starved disk; whether a pull or build runs, at every step.
 * Volume sizes are asked once too: `docker system df -v` takes a while on a big volume. Looks inside volumes go
 * through throwaway-image.ts keeperDocker, which pulls the throwaway image when missing and records what stayed
 * unchecked in `report`.
 */
export function hostKeeperDocker(
    report: { dryRun: boolean; uncheckedVolumes: UncheckedVolume[] },
    say: (line: string) => void,
): { docker: DockerApi; reach: () => string | null } {
    let unreachable: string | null | undefined;
    const reach = (): string | null => {
        if (unreachable === undefined) unreachable = dockerUnreachable();
        return unreachable;
    };
    let sizes: Map<string, number> | null = null;
    const host: DockerApi = {
        ...hostDocker,
        unavailable: () => unavailableWith(reach()),
        volumeSizes() {
            sizes ??= hostDocker.volumeSizes();
            return sizes;
        },
    };
    return { docker: keeperDocker(host, report, say), reach };
}

/** A volume name that says cargo build output: it holds `cargo_target` or ends in `_target`. */
const CARGO_TARGET_NAME = /cargo_target|_target$/i;

/** A cargo-target volume, its size as far as Docker reports it, and the containers that mount it. */
export type TargetVolume = { name: string; sizeGB: number | null; live: DockerContainer[]; stopped: DockerContainer[] };

/** A cargo-target volume as the keeper's report gives it: `inUse` says who uses it, null when it is idle. */
export type TargetVolumeReport = { name: string; sizeGB: number | null; inUse: string | null };

/** Whether `name` names a cargo-target volume: never an anonymous one, nor one whose name may hold data. */
const isTargetVolume = (name: string): boolean =>
    CARGO_TARGET_NAME.test(name) && !ANONYMOUS.test(name) && !DATA.test(name);

const mounts = (container: DockerContainer, name: string): boolean =>
    container.mounts.some((mount) => mount.type === "volume" && mount.volume === name);

/** The cargo-target volumes among `names`, with who mounts them, largest first (an unknown size last). */
export function targetVolumes(
    names: readonly string[],
    containers: readonly DockerContainer[],
    sizes: ReadonlyMap<string, number>,
): TargetVolume[] {
    return names
        .filter(isTargetVolume)
        .map((name) => {
            const users = containers.filter((container) => mounts(container, name));
            return {
                name,
                sizeGB: sizes.get(name) ?? null,
                live: users.filter(liveContainer),
                stopped: users.filter((container) => !liveContainer(container)),
            };
        })
        .sort((a, b) => (b.sizeGB ?? -1) - (a.sizeGB ?? -1));
}

/**
 * Every cargo-target volume on this machine; empty when Docker cannot list volumes (not installed, daemon not
 * reachable), and why not when it lists them but cannot read the containers that would tell who uses them.
 */
export function listTargetVolumes(docker: DockerApi = hostDocker): TargetVolume[] | string {
    const names = docker.volumes();
    if (typeof names === "string") return [];
    const named = names.filter(isTargetVolume);
    if (named.length === 0) return [];
    const containers = docker.containers();
    if (typeof containers === "string") return containers;
    return targetVolumes(named, containers, docker.volumeSizes());
}

const sizeText = (volume: { sizeGB: number | null }): string =>
    volume.sizeGB === null ? "size unknown" : gb(volume.sizeGB);

/** `container a (running) uses it` / `containers a (running), b (paused) use it`. */
const usersText = (containers: readonly DockerContainer[], verb: [string, string]): string => {
    const names = containers.map((container) => `${container.name} (${container.status})`).join(", ");
    return containers.length === 1 ? `container ${names} ${verb[0]} it` : `containers ${names} ${verb[1]} it`;
};

/** Who uses `volume` (live containers), or null when it is idle. */
const inUseText = (volume: TargetVolume): string | null =>
    volume.live.length === 0 ? null : usersText(volume.live, ["uses", "use"]);

/** `in use: <who>` or `idle: <which stopped containers mount it, or none>`. */
export function targetVolumeState(volume: TargetVolume): string {
    const inUse = inUseText(volume);
    if (inUse !== null) return `in use: ${inUse}`;
    if (volume.stopped.length === 0) return "idle: no container mounts it";
    return `idle: only stopped ${usersText(volume.stopped, ["mounts", "mount"])}`;
}

/** `docker volume <name> (<size>): <state>`, the line each volume gets in the keeper's report. */
export const targetVolumeLine = (volume: TargetVolume): string =>
    `docker volume ${volume.name} (${sizeText(volume)}): ${targetVolumeState(volume)}`;

/** `volume` as the keeper's report gives it. */
export const targetVolumeReport = (volume: TargetVolume): TargetVolumeReport => ({
    name: volume.name,
    sizeGB: volume.sizeGB,
    inUse: inUseText(volume),
});

/** The volumes of `report` a live container uses, as the run's last line and the disk-full alert name them. */
export function targetVolumesInUse(report: readonly TargetVolumeReport[]): InUse[] {
    return report.flatMap((volume) =>
        volume.inUse === null
            ? []
            : [{ path: `docker volume ${volume.name} (${sizeText(volume)})`, reason: volume.inUse }],
    );
}

/** Say each cargo-target volume's line (targetVolumeLine) as a keeper run starts; returns them for its report. */
export function sayTargetVolumes(docker: DockerApi, say: (line: string) => void): TargetVolumeReport[] {
    const volumes = listTargetVolumes(docker);
    if (typeof volumes === "string") {
        say(`docker cargo-target volumes: cannot tell who uses them (${volumes})`);
        return [];
    }
    for (const volume of volumes) say(targetVolumeLine(volume));
    return volumes.map(targetVolumeReport);
}

/**
 * The keeper's step 5: idle build volumes removed whole (docker-volumes.ts), then idle cargo-target volumes emptied in
 * place (emptyTargetVolumes); how many went either way. Whether Docker may be used is asked once for both halves.
 */
export function freeIdleVolumes(
    context: BuildVolumeContext,
    say: (line: string) => void,
    docker: DockerApi = hostDocker,
): number {
    let unavailable: string | null | undefined;
    const once: DockerApi = {
        ...docker,
        unavailable() {
            if (unavailable === undefined) unavailable = docker.unavailable();
            return unavailable;
        },
    };
    return freeBuildVolumes(context, say, once) + emptyTargetVolumes(context, say, once);
}

/** Why an idle cargo-target volume may not be emptied in place now, or null when it may (see the top). */
function emptyRefusal(volume: TargetVolume, docker: DockerApi): string | null {
    const data = volume.stopped.find((container) => DATA_IMAGE.test(container.image));
    if (data !== undefined) return `stopped container ${data.name} mounts it and its image ${data.image} keeps data`;
    // Just before it goes: a container may have started meanwhile, and the name alone does not make it cargo's.
    const containers = docker.containers();
    if (typeof containers === "string") return containers;
    const live = containers.filter((container) => liveContainer(container) && mounts(container, volume.name));
    if (live.length > 0) return usersText(live, ["uses", "use"]);
    const found = docker.volumeHas(volume.name, CARGO_TARGET_MARKERS);
    if (typeof found === "string") return `cannot look inside it (${found})`;
    return found.length > 0 ? null : "no cargo target marker inside it";
}

const LABEL = "step 5: idle cargo-target volume, emptied in place";

/**
 * Step 5's second half, after the idle build volumes went whole: empty in place each idle cargo-target volume still
 * there (largest first) until `context.stop()`; how many were emptied. Says nothing when Docker cannot be used: the
 * first half already said why.
 */
export function emptyTargetVolumes(
    context: BuildVolumeContext,
    say: (line: string) => void,
    docker: DockerApi = hostDocker,
): number {
    if (context.stop() || docker.unavailable() !== null) return 0;
    const volumes = listTargetVolumes(docker);
    if (typeof volumes === "string") return 0;
    let emptied = 0;
    for (const volume of volumes) {
        if (context.stop()) break;
        if (volume.live.length > 0) continue;
        const refusal = emptyRefusal(volume, docker);
        if (refusal !== null) {
            say(`kept docker volume ${volume.name} whole: ${refusal}`);
            continue;
        }
        const keeps = volume.stopped.length === 0 ? "" : `; ${usersText(volume.stopped, ["keeps", "keep"])}`;
        if (context.dryRun) {
            say(`would empty docker volume ${volume.name} (${sizeText(volume)}, ${LABEL}${keeps})`);
            context.simulate(volume.sizeGB ?? 0);
            emptied += 1;
            continue;
        }
        const before = context.free();
        const refused = docker.emptyVolume(volume.name);
        if (refused !== null) {
            say(`kept docker volume ${volume.name} whole: ${refused}`);
            continue;
        }
        emptied += 1;
        const freed = gb(Math.max(0, context.free() - before));
        say(`emptied docker volume ${volume.name} (${sizeText(volume)}), freed ${freed} (${LABEL}${keeps})`);
    }
    return emptied;
}
