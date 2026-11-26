// `bin/toli init` on a machine with less free disk than the disk keeper's default floor: the floor is sized from what
// is free, so the first tick never deletes build output on a fresh install (docs/disk.md "The floor at setup").
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { dfLine, keeperBox } from "./disk-fixture.ts";

const capacity = (root: string): unknown =>
    JSON.parse(readFileSync(join(root, "config", "machine.json"), "utf8")).capacity;
const freeDisk = (freeGB: number, totalGB: number): string => `kb=${Math.round(freeGB * 1048576)}\n${dfLine(totalGB)}`;

describe("disk floor at setup", () => {
    test("free disk under the default floor sizes the floor at half of it, says so and logs it", () => {
        const box = keeperBox();
        box.stub("df", freeDisk(6.5, 117));
        const said = box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        expect(capacity(box.root)).toEqual({ diskKeepGB: 3.2 });
        expect(said).toContain(
            "disk floor 3.2 GB (capacity.diskKeepGB): free disk 6.5 GB at setup is under the default floor 17.5 GB",
        );
        expect(readFileSync(join(box.root, "logs", "capacity.log"), "utf8")).toMatch(
            /^\S+Z bin\/toli init: diskKeepGB default -> 3\.2 \(free disk 6\.5 GB at setup is under the default floor 17\.5 GB\)\n$/,
        );
        // The first keeper run finds free disk over the floor and deletes nothing.
        expect(box.ok(["disk", "keep", "--dry-run"])).toContain("nothing to do");
    }, 60_000);

    test("enough free disk keeps the default floor, and re-running init never resizes it", () => {
        const box = keeperBox();
        box.stub("df", freeDisk(100, 1000));
        box.ok(["init", "--name", "m1", "--role", "coordinator"]);
        expect(capacity(box.root)).toBeUndefined();
        box.stub("df", freeDisk(6.4, 117));
        expect(box.ok(["init", "--name", "m1", "--role", "coordinator"])).not.toContain("disk floor");
        expect(capacity(box.root)).toBeUndefined();
    }, 60_000);
});
