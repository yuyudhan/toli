// T1066: on a machine that had never pulled busybox:latest, the keeper's emergency step kept two idle cargo-target
// volumes (30 GB) whole, since it looks inside a volume only from a local image, and the disk-full alert still said it
// had freed everything nothing uses. A keeper run now pulls the image once when it is missing; a failed pull, which
// leaves the volume whole and names it unchecked, is pinned where the old no-pull rule was (disk-release-lane.test.ts).
import { describe, expect } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { keeperBox, keeperTest } from "./disk-fixture.ts";
import { keep, laneDocker, laneTree } from "./disk-lane-fixture.ts";

describe("the keeper's throwaway image", () => {
    // T1066: an idle 17 GB cargo-target volume stayed through an emergency because busybox was never pulled.
    keeperTest("with no local image, the run pulls it first and the unused cache volume still goes", () => {
        const box = keeperBox();
        const marker = join(box.root, "cargo-target.volume");
        laneTree(box, 30, () => marker);
        const calls = laneDocker(box, marker, "pullable");
        const report = keep(box);
        const lines = report.lines.join("\n");
        expect(lines).toContain("pulled busybox:latest (not local; the keeper looks inside docker volumes with it)");
        expect(lines).toContain(
            "removed docker volume app_backend_cargo_target (104.5 GB), freed 70.0 GB (step 1: unused build-cache volume)",
        );
        expect(report.uncheckedVolumes).toEqual([]);
        // One pull, before the read-only look, which itself never pulls.
        const steps = calls().filter((call) => /^(pull|run|volume rm)\b/.test(call));
        expect(steps[0]).toBe("pull --quiet busybox:latest");
        expect(steps[1]).toContain("--pull never");
        expect(steps[1]).toContain("source=app_backend_cargo_target,target=/v,readonly");
        expect(steps.filter((call) => call.startsWith("pull"))).toHaveLength(1);
        expect(existsSync(marker)).toBe(false);
    });

    keeperTest("with the image local, nothing is pulled and the run reports no unchecked volume", () => {
        const box = keeperBox();
        const marker = join(box.root, "cargo-target.volume");
        laneTree(box, 30, () => marker);
        const calls = laneDocker(box, marker, "local");
        const report = keep(box);
        expect(report.lines.join("\n")).toContain(
            "removed docker volume app_backend_cargo_target (104.5 GB), freed 70.0 GB (step 1: unused build-cache volume)",
        );
        expect(report.uncheckedVolumes).toEqual([]);
        expect(report.lines.join("\n")).not.toContain("pull busybox");
        expect(calls().filter((call) => call.startsWith("pull"))).toEqual([]);
    });
});
