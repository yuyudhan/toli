// A release lane beside Docker volumes, for the keeper's tests (disk-release-lane, disk-throwaway-image): a project
// with build output on a stubbed disk, and a docker stub with an unused cargo-target cache volume.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeepReport } from "../src/fleet/disk.ts";
import { buildOutput } from "./disk-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

/**
 * Machine m1 with project alpha (a cargo target, node_modules, dist), on a 200 GB disk (emergency level 6 GB, floor
 * 50): `whileThere` GB free while `holder(clone)` exists (freeWhileThere).
 */
export function laneTree(box: Sandbox, whileThere: number, holder: (clone: string) => string): string {
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = realpathSync(withProject(box, "alpha"));
    buildOutput(box, clone);
    box.stub("sccache", "exit 2");
    freeWhileThere(box, holder(clone), whileThere);
    return clone;
}

/** `whileThere` GB free while `path` exists, 100 GB once it is gone. */
export function freeWhileThere(box: Sandbox, path: string, whileThere: number): void {
    box.stub(
        "df",
        `if [ -e "${path}" ]; then kb=${whileThere * 1048576}; else kb=${100 * 1048576}; fi
printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x 209715200 1 %s 50%% /\\n' "$kb"`,
    );
}

/**
 * A docker stub listing `app_backend_cargo_target` (no container, there while `marker` exists), `app_e2e_s3_data` (no
 * container, a data name), `web_node_modules` (a stopped container's) and `live_target` (a running container's);
 * it logs every call and removes only the unused cache volume. The throwaway image is local (`local`), or absent and
 * then either pulled when asked (`pullable`) or refused (`absent`).
 */
export function laneDocker(
    box: Sandbox,
    marker: string,
    image: "local" | "pullable" | "absent" = "local",
): () => string[] {
    writeFileSync(marker, "");
    const imageFile = join(box.root, "busybox.image");
    if (image === "local") writeFileSync(imageFile, "");
    const inspect = join(box.root, "inspect.json");
    writeFileSync(
        inspect,
        JSON.stringify([
            {
                Id: "c1",
                Name: "/web-1",
                State: { Status: "exited" },
                Mounts: [{ Type: "volume", Name: "web_node_modules", Destination: "/app/node_modules" }],
            },
            {
                Id: "c2",
                Name: "/api-1",
                State: { Status: "running" },
                Mounts: [{ Type: "volume", Name: "live_target", Destination: "/app/target" }],
            },
        ]),
    );
    const log = join(box.root, "docker.calls");
    box.stub(
        "docker",
        `printf '%s\\n' "$*" >> "${log}"
case "$*" in
info*) echo 29 ;;
"image inspect"*) if [ -e "${imageFile}" ]; then echo sha256:busybox; else echo "Error: No such image: busybox:latest" >&2; exit 1; fi ;;
${image === "pullable" ? `pull*) touch "${imageFile}"; echo docker.io/library/busybox:latest ;;` : ""}
pull*) echo "Error: the test refuses $*" >&2; exit 1 ;;
"volume ls -q") [ -e "${marker}" ] && echo app_backend_cargo_target; printf 'app_e2e_s3_data\\nweb_node_modules\\nlive_target\\n' ;;
"ps -aq --no-trunc") printf 'c1\\nc2\\n' ;;
"container inspect c1 c2") cat "${inspect}" ;;
"system df -v") printf 'Local Volumes space usage:\\n\\nVOLUME NAME LINKS SIZE\\napp_backend_cargo_target 0 112.2GB\\napp_e2e_s3_data 0 16GB\\n\\n' ;;
"run "*source=app_backend_cargo_target,*) echo CACHEDIR.TAG; echo debug/.fingerprint ;;
"volume rm app_backend_cargo_target") rm -f "${marker}"; echo app_backend_cargo_target ;;
"rm "*|"volume rm"*) echo "Error: the test refuses $*" >&2; exit 1 ;;
*) echo "Total reclaimed space: 0B" ;;
esac`,
    );
    return () => (existsSync(log) ? readFileSync(log, "utf8").split("\n") : []);
}

/** One keeper run by hand with floor 50 GB, its `--json` report. */
export const keep = (box: Sandbox): KeepReport =>
    JSON.parse(box.ok(["disk", "keep", "--floor", "50", "--json"], { env: { TOLI_DRY_RUN: "0" } })) as KeepReport;
