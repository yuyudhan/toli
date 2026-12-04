// The disk keeper's throwaway image (T1066): busybox, a few MB with `sh` and `rm`, which its throwaway containers run
// to look inside a Docker volume read-only, empty one in place, or remove root-owned files. Those containers never
// pull it (`--pull never`), so no removal or emptying waits on the network; instead a keeper run pulls it once,
// bounded and logged, when it is not local, just before the run's first look inside a volume (keeperDocker), so a run
// with no volume to look at costs no Docker call for it. A volume no step could look inside (no local image, a failed
// `docker run`) is kept whole and recorded in the run's report, so its last line and the disk-full alert name it with
// its size instead of implying nothing idle is left (disk-hold.ts).
import { run } from "../core/util.ts";
import type { DockerApi } from "./docker-volumes.ts";

export const THROWAWAY_IMAGE = "busybox:latest";
const IMAGE_INSPECT_TIMEOUT_MS = 120_000;
/** The pull: bounded, so a slow or unreachable registry holds the keeper up for two minutes at most. */
const PULL_TIMEOUT_MS = 120_000;

/** Whether the throwaway image is local. */
const throwawayLocal = (): boolean =>
    run(["docker", "image", "inspect", "--format", "{{.Id}}", THROWAWAY_IMAGE], { timeoutMs: IMAGE_INSPECT_TIMEOUT_MS })
        .code === 0;

/** Why the throwaway image cannot run here (its containers never pull), or null when it can; `purpose` says for what. */
export function noThrowaway(purpose: string): string | null {
    return throwawayLocal() ? null : `no local ${THROWAWAY_IMAGE} image ${purpose}`;
}

/** A volume a keeper run could not look inside, so kept whole (KeepReport.uncheckedVolumes): its size, and why. */
export type UncheckedVolume = { name: string; sizeGB: number | null; reason: string };

/**
 * `docker` for one keeper run. Before its first look inside a volume, which a step makes only once Docker may be used
 * (not while a pull or build runs), the throwaway image is pulled if it is missing (a dry run only says it would),
 * with a line saying how that went. Each volume it could not look inside goes into the run's
 * `report.uncheckedVolumes`, largest first, and leaves it once a later look, removal or emptying of it succeeds.
 */
export function keeperDocker(
    docker: DockerApi,
    report: { dryRun: boolean; uncheckedVolumes: UncheckedVolume[] },
    say: (line: string) => void,
): DockerApi {
    let imageChecked = false;
    const ensureImage = (): void => {
        if (imageChecked) return;
        imageChecked = true;
        if (throwawayLocal()) return;
        const why = "not local; the keeper looks inside docker volumes with it";
        if (report.dryRun) {
            say(`would pull ${THROWAWAY_IMAGE} (${why})`);
            return;
        }
        const pulled = run(["docker", "pull", "--quiet", THROWAWAY_IMAGE], { timeoutMs: PULL_TIMEOUT_MS });
        const error = (pulled.stderr || pulled.stdout).trim().split("\n")[0] || `exit ${pulled.code}`;
        say(
            pulled.code === 0
                ? `pulled ${THROWAWAY_IMAGE} (${why})`
                : `could not pull ${THROWAWAY_IMAGE} (${error}): docker volumes the keeper must look inside stay unchecked`,
        );
    };
    const unchecked = report.uncheckedVolumes;
    const forget = (name: string): void => {
        const at = unchecked.findIndex((volume) => volume.name === name);
        if (at >= 0) unchecked.splice(at, 1);
    };
    const forgetOnSuccess = (name: string, refused: string | null): string | null => {
        if (refused === null) forget(name);
        return refused;
    };
    return {
        ...docker,
        volumeHas(name, paths) {
            ensureImage();
            const found = docker.volumeHas(name, paths);
            forget(name);
            if (typeof found === "string") {
                unchecked.push({ name, sizeGB: docker.volumeSizes().get(name) ?? null, reason: found });
                unchecked.sort((a, b) => (b.sizeGB ?? -1) - (a.sizeGB ?? -1));
            }
            return found;
        },
        removeVolume: (name) => forgetOnSuccess(name, docker.removeVolume(name)),
        emptyVolume: (name) => forgetOnSuccess(name, docker.emptyVolume(name)),
    };
}
