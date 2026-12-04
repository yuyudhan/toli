// The disk keeper's rule for a build folder it deleted that grew back (src/fleet/disk-regrown.ts): a small one stays
// while free disk is over the emergency level, a large idle one goes again, and one in use never goes.
import { describe, expect } from "bun:test";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ageOutput, clones, dfLine, keep, keeperBox, keeperTest, setCapacity } from "./disk-fixture.ts";
import { type Sandbox, tempDir } from "./helpers.ts";

/** Record in the sandbox's state/disk-keep.deleted.json that the keeper deleted `path` `minutes` ago; returns when. */
function recordDeletion(box: Sandbox, path: string, minutes: number): number {
    const at = Date.now() - minutes * 60_000;
    mkdirSync(join(box.root, "state"), { recursive: true });
    writeFileSync(join(box.root, "state", "disk-keep.deleted.json"), JSON.stringify({ [path]: at }));
    return at;
}

/** A `du -sk` stub: `path` holds `sizeGB` (until it is deleted), every other folder 4 KB. */
function fakeSize(box: Sandbox, path: string, sizeGB: number): void {
    const kb = Math.round(sizeGB * 1048576);
    box.stub("du", `p="$2"; if [ "$p" = "${path}" ] && [ -e "$p" ]; then echo "${kb}\t$p"; else echo "4\t$p"; fi`);
}

/** One idle clone's target the keeper deleted `minutes` ago and that grew back to `sizeGB`; floor 34, emergency 30. */
function regrownTarget(minutes: number, sizeGB: number): { box: Sandbox; alpha: string; target: string; at: number } {
    const box = keeperBox();
    const [alpha = ""] = clones(box, ["alpha"]);
    ageOutput(alpha, 300);
    setCapacity(box, { diskKeepGB: 34 });
    const target = join(alpha, "target");
    const at = recordDeletion(box, target, minutes);
    fakeSize(box, target, sizeGB);
    return { box, alpha, target, at };
}

describe("the disk keeper and a folder it deleted that grew back", () => {
    keeperTest("a large idle target goes again under the floor, over the emergency level", () => {
        const { box, target } = regrownTarget(51, 21);
        // A 1000 GB disk: floor 34, emergency level 30. 31 GB free until the target goes, 52 GB after.
        box.stub(
            "df",
            `if [ -e "${target}" ]; then kb=$((31 * 1048576)); else kb=$((52 * 1048576)); fi\n${dfLine(1000)}`,
        );
        const lines = keep(box, []).lines.join("\n");
        expect(lines).not.toContain(`skipped ${target}`);
        expect(lines).toContain(`deleted ${target}, freed 21.0 GB (step 1: idle target)`);
        expect(existsSync(target)).toBe(false);
    });

    keeperTest("a small target stays, and the done line names it with its size and expiry (T2122)", () => {
        const { box, target, at } = regrownTarget(5, 0.6);
        box.stub("df", `kb=$((31 * 1048576))\n${dfLine(1000)}`);
        const lines = keep(box, []).lines.join("\n");
        expect(lines).toContain(`skipped ${target}: the keeper deleted it 5 min ago and it grew back to 0.6 GB`);
        expect(lines).not.toContain(`deleted ${target}`);
        expect(existsSync(join(target, "debug", "deps", "libx.rlib"))).toBe(true);
        const until = `${new Date(at + 6 * 3_600_000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
        const done = lines.split("\n").find((line) => line.startsWith("done, still under the floor")) ?? "";
        expect(done).toContain(`left alone as regrown: ${target} (0.6 GB, until ${until})`);
    });

    keeperTest("a large target is never deleted while a process works in its checkout", () => {
        const { box, alpha, target } = regrownTarget(51, 21);
        const proc = tempDir("proc");
        mkdirSync(join(proc, "4201"));
        symlinkSync(join(alpha, "web"), join(proc, "4201", "cwd"));
        box.stub("df", `kb=$((31 * 1048576))\n${dfLine(1000)}`);
        const lines = keep(box, [], { TOLI_PLATFORM: "linux", TOLI_PROC_DIR: proc }).lines.join("\n");
        expect(lines).toContain(`skipped ${target}: process 4201 runs in ${join(alpha, "web")}`);
        expect(lines).not.toContain(`deleted ${target}`);
        expect(existsSync(join(target, "debug", "deps", "libx.rlib"))).toBe(true);
    });

    keeperTest(
        "a big target that refilled within hours goes again under the floor, over the emergency level (T1429)",
        () => {
            // The incident: a 49.5 GB target deleted 4 h ago refilled to 64 GB; a 233 GB disk, floor 34.9, emergency
            // level 6.9, free 27.7 GB. Left alone, the disk went on to 0.1 GB before the emergency level freed it.
            const { box, target } = regrownTarget(240, 64);
            setCapacity(box, { diskKeepGB: 34.9 });
            const before = Math.round(27.7 * 1048576);
            const after = Math.round(91.7 * 1048576);
            box.stub("df", `if [ -e "${target}" ]; then kb=${before}; else kb=${after}; fi\n${dfLine(233)}`);
            const lines = keep(box, []).lines.join("\n");
            expect(lines).not.toContain(`skipped ${target}`);
            expect(lines).toContain(`deleted ${target}, freed 64.0 GB (step 1: idle target)`);
            expect(existsSync(target)).toBe(false);
        },
    );

    keeperTest("a regrown target whose size du cannot read in full is never left alone as small (T1429)", () => {
        const { box, target } = regrownTarget(240, 0);
        // du reads only part of it (a root-owned subfolder, a timeout on a starved disk): a total far under its size.
        box.stub(
            "du",
            `p="$2"; if [ "$p" = "${target}" ] && [ -e "$p" ]; then echo "du: cannot read directory '$p/debug': Permission denied" >&2; echo "512\t$p"; exit 1; fi; echo "4\t$p"`,
        );
        box.stub(
            "df",
            `if [ -e "${target}" ]; then kb=$((31 * 1048576)); else kb=$((52 * 1048576)); fi\n${dfLine(1000)}`,
        );
        const lines = keep(box, []).lines.join("\n");
        expect(lines).not.toContain(`skipped ${target}`);
        expect(lines).toContain(`deleted ${target}, freed 21.0 GB (step 1: idle target)`);
        expect(existsSync(target)).toBe(false);
    });
});
