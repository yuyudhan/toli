// T3133: a release gate started at a few GB free filled the disk to 0 while the keeper had to leave its target whole.
// A gate this run would start (`gate run`, `push --gate`) now runs the disk keeper first when free disk is under the
// floor, and refuses, saying why, while it is still under; a gate that passed or runs already is not held up.
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { buildOutput, dfLine, keeperBox, setCapacity } from "./disk-fixture.ts";
import { recipe, records, runs } from "./gate-fixture.ts";
import { type Sandbox, withProject } from "./helpers.ts";

// Gates run real detached runners and wait on them; on a loaded machine one test can take tens of seconds.
setDefaultTimeout(120_000);

const REAL = { TOLI_DRY_RUN: "0" };

/**
 * A coordinator with project app, whose clone holds idle build output, on a 400 GB disk with a floor of 50 GB: `df`
 * reports `low` GB free while `whileThere` exists, else 100 GB. Returns the clone.
 */
function lowDisk(box: Sandbox, low: number, whileThere: (clone: string) => string): string {
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    const clone = realpathSync(withProject(box, "app"));
    buildOutput(box, clone);
    setCapacity(box, { diskKeepGB: 50 });
    box.stub("docker", "exit 1");
    box.stub("sccache", "exit 2");
    const path = whileThere(clone);
    box.stub(
        "df",
        `if [ -e "${path}" ]; then kb=$((${low} * 1048576)); else kb=$((100 * 1048576)); fi\n${dfLine(400)}`,
    );
    return clone;
}

describe("a gate under the disk floor", () => {
    test("is refused when the keeper cannot get free disk back to the floor, and never starts", () => {
        const box = keeperBox();
        lowDisk(box, 20, () => box.root);
        const verify = recipe(box, "verify", "echo all green");
        const refused = box.toli(["gate", "run", "app", "--recipe", verify], { env: REAL });
        expect(refused.code).toBe(1);
        expect(refused.stdout).toContain("disk: free 20.0 GB is under the floor 50.0 GB: running the disk keeper");
        expect(refused.stderr).toContain(`refusing to run the gate ${verify} in `);
        expect(refused.stderr).toContain("free disk 20.0 GB is under the floor 50.0 GB (capacity.diskKeepGB)");
        expect(refused.stderr).toContain("bin/toli disk keep --dry-run");
        expect(runs(box)).toBe(0);
        expect(records(box)).toEqual([]);

        box.ok(["project", "set", "app", "--standing-push", "yes"]);
        const pushed = box.toli(["push", "app", "--gate", verify], { env: REAL });
        expect(pushed.code).toBe(1);
        expect(pushed.stderr).toContain(`refusing to run the gate ${verify} in `);
        expect(runs(box)).toBe(0);
    });

    // T1066: a build-cache volume the keeper could not look inside (no local busybox, and its pull failed) is named
    // in the refusal with its size and why, as the keeper's last line names it.
    test("names each docker volume the keeper could not look inside, with its size and why", () => {
        const box = keeperBox();
        lowDisk(box, 20, () => box.root);
        box.stub(
            "docker",
            `case "$*" in
info*) echo 29 ;;
"volume ls -q") echo app_backend_cargo_target ;;
"ps -aq --no-trunc") ;;
"system df -v") printf 'Local Volumes space usage:\\n\\nVOLUME NAME LINKS SIZE\\napp_backend_cargo_target 0 18.6GB\\n\\n' ;;
"image inspect"*) echo "Error: No such image: busybox:latest" >&2; exit 1 ;;
pull*) echo "Error: offline" >&2; exit 1 ;;
*) exit 1 ;;
esac`,
        );
        const verify = recipe(box, "verify", "echo all green");
        const refused = box.toli(["gate", "run", "app", "--recipe", verify], { env: REAL });
        expect(refused.code).toBe(1);
        expect(refused.stderr).toContain(
            "; left unchecked, kept whole: docker volume app_backend_cargo_target (17.3 GB) (could not look inside it: no local busybox:latest image to look with)",
        );
        expect(runs(box)).toBe(0);
    });

    test("starts once the keeper it runs first frees enough", () => {
        const box = keeperBox();
        const clone = lowDisk(box, 20, (dir) => join(dir, "target"));
        const verify = recipe(box, "verify", "echo all green");
        const ran = box.ok(["gate", "run", "app", "--recipe", verify], { env: REAL });
        expect(ran).toContain("disk: free 20.0 GB -> 100.0 GB, back at the floor; starting the gate");
        expect(ran).toContain("passed");
        expect(existsSync(join(clone, "target"))).toBe(false);
        expect(runs(box)).toBe(1);
    });

    test("that already passed on this tree is skipped as before, whatever the free disk", () => {
        const box = keeperBox();
        const clone = lowDisk(box, 20, (dir) => join(dir, "flag"));
        const verify = recipe(box, "verify", "echo all green");
        box.ok(["gate", "run", "app", "--recipe", verify], { env: REAL });
        box.stub("df", `kb=$((20 * 1048576))\n${dfLine(400)}`);
        const again = box.ok(["gate", "run", "app", "--recipe", verify], { env: REAL });
        expect(again).toContain("skipping the re-run");
        expect(again).not.toContain("disk:");
        expect(existsSync(join(clone, "target"))).toBe(true);
        expect(runs(box)).toBe(1);
    });

    test("in a dry run runs no keeper, says what a real run would do, and starts", () => {
        const box = keeperBox();
        const clone = lowDisk(box, 20, () => box.root);
        const verify = recipe(box, "verify", "echo all green");
        const ran = box.ok(["gate", "run", "app", "--recipe", verify], { env: { TOLI_DRY_RUN: "1" } });
        expect(ran).toContain(
            "disk: dry run, starting the gate anyway: free 20.0 GB is under the floor 50.0 GB, so a real run would run " +
                "the disk keeper first and refuse the gate while free disk stays under the floor",
        );
        expect(ran).not.toContain("running the disk keeper");
        expect(ran).toContain("passed");
        expect(existsSync(join(clone, "target"))).toBe(true);
        expect(runs(box)).toBe(1);
    });
});
