// T879: a live stack's cargo target in a Docker named volume (`<project>_backend_cargo_target`) was invisible to the
// disk keeper, whose report and alerts named only host folders. The keeper now lists every cargo-target volume with
// its size and who uses it, names those in use where it names folders in use, and empties an idle one in place.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { KeepReport } from "../src/fleet/disk.ts";
import {
    emptyTargetVolumes,
    listTargetVolumes,
    targetVolumeLine,
    targetVolumeReport,
    targetVolumesInUse,
} from "../src/fleet/docker-targets.ts";
import type { DockerApi, DockerContainer, DockerMount } from "../src/fleet/docker-volumes.ts";
import { buildOutput, dfLine, holdLock, keeperBox, keeperTest, setCapacity } from "./disk-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

const volumeMount = (volume: string, destination = "/app/target"): DockerMount => ({
    type: "volume",
    volume,
    source: "",
    destination,
});
const sourcesMount: DockerMount = { type: "bind", volume: "/home/me/app", source: "/home/me/app", destination: "/app" };

const container = (name: string, status: string, image: string, ...mounts: DockerMount[]): DockerContainer => ({
    id: name,
    name,
    status,
    image,
    mounts,
});

/**
 * A fake Docker: `volumes` with their sizes (GB); `containers` (a function: what the next read returns); a look inside
 * a volume finds `contents[name]` (a cargo target's `CACHEDIR.TAG` when not given); every volume emptied.
 */
function fakeDocker(
    volumes: Record<string, number>,
    containers: () => DockerContainer[] | string,
    options: { unavailable?: string; volumes?: string; contents?: Record<string, string[]> } = {},
): DockerApi & { emptied: string[] } {
    const emptied: string[] = [];
    return {
        emptied,
        unavailable: () => options.unavailable ?? null,
        volumes: () => options.volumes ?? Object.keys(volumes),
        containers,
        volumeSizes: () => new Map(Object.entries(volumes)),
        volumeHas: (name, paths) =>
            paths.filter((path) => (options.contents?.[name] ?? ["CACHEDIR.TAG"]).includes(path)),
        removeContainer: (id) => `the test refuses docker rm ${id}`,
        removeVolume: (name) => `the test refuses docker volume rm ${name}`,
        emptyVolume: (name) => {
            emptied.push(name);
            return null;
        },
    };
}

const live = container("app-backend-1", "running", "rust:1.82", sourcesMount, volumeMount("app_backend_cargo_target"));
const stopped = container("web-1", "exited", "rust:1.82", sourcesMount, volumeMount("web_target"));
const sizes = {
    app_backend_cargo_target: 140,
    web_target: 5,
    cargo_target_dir: 1,
    x_db_target: 50,
    app_node_modules: 9,
    x_targets: 9,
    app_pgdata: 9,
    ["a".repeat(64)]: 9,
};

describe("cargo-target docker volumes", () => {
    test("each is found with its size and who uses it; data, other and anonymous volumes are not", () => {
        const docker = fakeDocker(sizes, () => [live, stopped]);
        const found = listTargetVolumes(docker);
        if (typeof found === "string") throw new Error(found);
        expect(found.map(targetVolumeLine)).toEqual([
            "docker volume app_backend_cargo_target (140.0 GB): in use: container app-backend-1 (running) uses it",
            "docker volume web_target (5.0 GB): idle: only stopped container web-1 (exited) mounts it",
            "docker volume cargo_target_dir (1.0 GB): idle: no container mounts it",
        ]);
        expect(targetVolumesInUse(found.map(targetVolumeReport))).toEqual([
            {
                path: "docker volume app_backend_cargo_target (140.0 GB)",
                reason: "container app-backend-1 (running) uses it",
            },
        ]);
    });

    test("no docker or no daemon lists nothing; unreadable containers say why", () => {
        const absent = fakeDocker(sizes, () => [], { volumes: "docker volume ls failed, exit 127" });
        expect(listTargetVolumes(absent)).toEqual([]);
        const unreadable = fakeDocker(sizes, () => "docker container inspect failed (exit 1)");
        expect(listTargetVolumes(unreadable)).toBe("docker container inspect failed (exit 1)");
    });

    test("an idle one is emptied in place; one in use, a database's or one without cargo's markers stays", () => {
        const seed = container("seed-1", "exited", "postgres:16", volumeMount("seed_target"));
        const docker = fakeDocker({ ...sizes, seed_target: 3, export_target: 2 }, () => [live, stopped, seed], {
            contents: { export_target: ["report.csv"] },
        });
        const lines: string[] = [];
        const context = { dryRun: false, free: () => 1, stop: () => false, simulate: () => undefined };
        expect(emptyTargetVolumes(context, (line) => lines.push(line), docker)).toBe(2);
        expect(docker.emptied).toEqual(["web_target", "cargo_target_dir"]);
        expect(lines).toEqual([
            "emptied docker volume web_target (5.0 GB), freed 0.0 GB (step 5: idle cargo-target volume, emptied in place; container web-1 (exited) keeps it)",
            "kept docker volume seed_target whole: stopped container seed-1 mounts it and its image postgres:16 keeps data",
            "kept docker volume export_target whole: no cargo target marker inside it",
            "emptied docker volume cargo_target_dir (1.0 GB), freed 0.0 GB (step 5: idle cargo-target volume, emptied in place)",
        ]);
    });

    test("a container that starts before the volume goes keeps it; a dry run and an unusable docker empty nothing", () => {
        let reads = 0;
        const started = { ...stopped, status: "running" };
        const docker = fakeDocker({ web_target: 5 }, () => (reads++ === 0 ? [stopped] : [started]));
        const lines: string[] = [];
        const context = { dryRun: false, free: () => 1, stop: () => false, simulate: () => undefined };
        expect(emptyTargetVolumes(context, (line) => lines.push(line), docker)).toBe(0);
        expect(lines).toEqual(["kept docker volume web_target whole: container web-1 (running) uses it"]);

        const simulated: number[] = [];
        const dry = fakeDocker({ web_target: 5 }, () => [stopped]);
        const planned: string[] = [];
        const dryContext = { ...context, dryRun: true, simulate: (gb: number) => simulated.push(gb) };
        expect(emptyTargetVolumes(dryContext, (line) => planned.push(line), dry)).toBe(1);
        expect(planned).toEqual([
            "would empty docker volume web_target (5.0 GB, step 5: idle cargo-target volume, emptied in place; container web-1 (exited) keeps it)",
        ]);
        expect(simulated).toEqual([5]);
        expect(dry.emptied).toEqual([]);

        const busy = fakeDocker({ web_target: 5 }, () => [stopped], {
            unavailable: "pid 7 `docker pull x` is running",
        });
        expect(emptyTargetVolumes(context, () => undefined, busy)).toBe(0);
        expect(busy.emptied).toEqual([]);
    });
});

/**
 * A 200 GB disk with 1 GB free (emergency level 6 GB) and beta's target held by a cargo lock. Docker lists the
 * cargo-target volumes `app_backend_cargo_target` (140 GB, its stack running) and `web_target` (5 GB, its container
 * stopped beside a bind mount of the sources, so step 5 cannot remove it whole); emptying `web_target` brings free
 * disk to 10 GB. Every docker call is logged. Without `imageLocal` the throwaway image is not local and a pull fails.
 */
function stackTree(box: Sandbox, imageLocal = true) {
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const busy = realpathSync(withProject(box, "beta"));
    buildOutput(box, busy);
    const full = join(box.root, "web_target.full");
    writeFileSync(full, "");
    const inspect = join(box.root, "inspect.json");
    writeFileSync(
        inspect,
        JSON.stringify([
            {
                Id: "c1",
                Name: "/app-backend-1",
                State: { Status: "running" },
                Config: { Image: "rust:1.82" },
                Mounts: [
                    { Type: "bind", Source: "/home/me/app", Destination: "/app" },
                    { Type: "volume", Name: "app_backend_cargo_target", Destination: "/app/target" },
                ],
            },
            {
                Id: "c2",
                Name: "/web-1",
                State: { Status: "exited" },
                Config: { Image: "rust:1.82" },
                Mounts: [
                    { Type: "bind", Source: "/home/me/web", Destination: "/web" },
                    { Type: "volume", Name: "web_target", Destination: "/web/target" },
                ],
            },
        ]),
    );
    const log = join(box.root, "docker.calls");
    box.stub(
        "docker",
        `printf '%s\\n' "$*" >> "${log}"
case "$*" in
info*) echo 29 ;;
${imageLocal ? "" : `"image inspect"*) echo "Error: No such image: busybox:latest" >&2; exit 1 ;;\npull*) echo "Error: offline" >&2; exit 1 ;;`}
"volume ls -q") printf 'app_backend_cargo_target\\nweb_target\\n' ;;
"ps -aq --no-trunc") printf 'c1\\nc2\\n' ;;
"container inspect c1 c2") cat "${inspect}" ;;
"system df -v") printf 'Local Volumes space usage:\\n\\nVOLUME NAME LINKS SIZE\\napp_backend_cargo_target 1 140GB\\nweb_target 1 5GB\\n\\nBuild cache usage: 0B\\n' ;;
*"source=web_target,target=/v,readonly busybox:latest"*) echo CACHEDIR.TAG ;;
*"source=web_target,target=/v busybox:latest"*) rm -f "${full}" ;;
"run "*|"rm "*|"volume rm"*) echo "Error: the test refuses $*" >&2; exit 1 ;;
*) echo "Total reclaimed space: 0B" ;;
esac`,
    );
    box.stub("sccache", "exit 2");
    box.stub("df", `if [ -e "${full}" ]; then kb=1048576; else kb=${10 * 1048576}; fi\n${dfLine(200)}`);
    return {
        busy,
        calls: (): string[] => (existsSync(log) ? readFileSync(log, "utf8").split("\n") : []),
        release: holdLock(join(busy, "target", "debug", ".cargo-lock")),
    };
}

describe("cargo-target docker volumes in the keeper", () => {
    keeperTest("its report lists them with sizes, empties the idle one in place and names the one in use", () => {
        const box = keeperBox();
        const { calls, release } = stackTree(box);
        try {
            const keep = ["disk", "keep", "--floor", "50", "--json"];
            const report = JSON.parse(box.ok(keep, { env: { TOLI_DRY_RUN: "0" } })) as KeepReport;
            const lines = report.lines.join("\n");
            expect(report.dockerVolumes).toEqual([
                {
                    name: "app_backend_cargo_target",
                    sizeGB: 140e9 / 2 ** 30,
                    inUse: "container app-backend-1 (running) uses it",
                },
                { name: "web_target", sizeGB: 5e9 / 2 ** 30, inUse: null },
            ]);
            expect(lines).toContain(
                "docker volume app_backend_cargo_target (130.4 GB): in use: container app-backend-1 (running) uses it",
            );
            expect(lines).toContain(
                "docker volume web_target (4.7 GB): idle: only stopped container web-1 (exited) mounts it",
            );
            expect(lines).toContain(
                "emptied docker volume web_target (4.7 GB), freed 9.0 GB (step 5: idle cargo-target volume, emptied in place; container web-1 (exited) keeps it)",
            );
            expect(lines).toContain("left in use: ");
            expect(lines).toContain(
                "docker volume app_backend_cargo_target (130.4 GB) (container app-backend-1 (running) uses it)",
            );
            // Nothing in use was emptied, and no container or volume was removed.
            expect(calls().filter((call) => call.includes("source=app_backend_cargo_target"))).toEqual([]);
            expect(calls().filter((call) => call.startsWith("rm ") || call.startsWith("volume rm"))).toEqual([]);
        } finally {
            release();
        }
    });

    keeperTest("the disk-full alert names a volume a running stack uses beside the folders in use", () => {
        const box = keeperBox();
        const { release } = stackTree(box);
        // Emptying web_target frees nothing here: free disk stays under the emergency level, beta's target in use.
        box.stub("df", `kb=1048576\n${dfLine(200)}`);
        try {
            box.ok(["disk", "keep", "--floor", "50", "--json"], { env: { TOLI_DRY_RUN: "0" } });
            const item = box
                .ok(["inbox", "list"])
                .split("\n")
                .find((line) => line.includes("disk full on m1"));
            const body = readFileSync(item?.split("\t").at(-1) ?? "", "utf8");
            expect(body).toContain(
                "Docker volumes of cargo build output that running containers use (never emptied while in use):\n- docker volume app_backend_cargo_target (130.4 GB): container app-backend-1 (running) uses it",
            );
        } finally {
            release();
        }
    });

    // T1066: with no image to look inside it with, an idle cargo-target volume stayed while the alert said the keeper
    // had freed everything nothing uses.
    keeperTest(
        "the disk-full alert and the run's last line name a volume it could not look inside, with its size",
        () => {
            const box = keeperBox();
            const { calls, release } = stackTree(box, false);
            box.stub("df", `kb=1048576\n${dfLine(200)}`);
            try {
                const keep = ["disk", "keep", "--floor", "50", "--json"];
                const report = JSON.parse(box.ok(keep, { env: { TOLI_DRY_RUN: "0" } })) as KeepReport;
                const lines = report.lines.join("\n");
                expect(lines).toContain("could not pull busybox:latest (Error: offline)");
                expect(lines).toContain(
                    "kept docker volume web_target whole: cannot look inside it (no local busybox:latest image to look with)",
                );
                expect(lines).toContain(
                    "left unchecked, kept whole: docker volume web_target (4.7 GB) (could not look inside it: no local busybox:latest image to look with)",
                );
                expect(lines).not.toContain("nothing more is rebuildable and free right now");
                const item = box
                    .ok(["inbox", "list"])
                    .split("\n")
                    .find((line) => line.includes("disk full on m1"));
                expect(item).toContain("1 unchecked docker volume(s) left");
                const body = readFileSync(item?.split("\t").at(-1) ?? "", "utf8");
                expect(body).toContain(
                    "could not look inside some Docker volumes (below), which may still hold idle build output",
                );
                expect(body).not.toContain("The keeper deleted every build folder nothing uses; these are in use");
                expect(body).toContain(
                    "- docker volume web_target (4.7 GB): could not look inside it: no local busybox:latest image to look with",
                );
                expect(calls().filter((call) => call.startsWith("run ") || call.startsWith("volume rm"))).toEqual([]);
            } finally {
                release();
            }
        },
    );

    keeperTest("with the keeper off the low-disk alert lists every one with its size and who uses it", () => {
        const box = keeperBox();
        const { calls, release } = stackTree(box);
        setCapacity(box, { diskKeepGB: 50, diskKeep: false });
        try {
            box.ok(["disk", "alert"]);
            const item = box
                .ok(["inbox", "list"])
                .split("\n")
                .find((line) => line.includes("disk low on m1"));
            const body = readFileSync(item?.split("\t").at(-1) ?? "", "utf8");
            expect(body).toContain(
                [
                    "Docker volumes of cargo build output:",
                    "- docker volume app_backend_cargo_target (130.4 GB): in use: container app-backend-1 (running) uses it",
                    "- docker volume web_target (4.7 GB): idle: only stopped container web-1 (exited) mounts it",
                ].join("\n"),
            );
            expect(calls().filter((call) => call.startsWith("run "))).toEqual([]);
        } finally {
            release();
        }
    });
});
