// A project whose checks take the heavy-build slot themselves at their first heavy step (`project set
// --slot-at-heavy-step yes`, T2257): its gate or pre-push hook runs its cheap steps (guards, spelling, formatting,
// type checks, lint) beside a busy slot, and holds one slot only from its first `bin/toli build-slot` step to its end.
// A cheap step's failure fails the check without ever queueing. Projects without the setting keep one slot for the
// whole run (tests/build-slot-push.test.ts).
import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Resources } from "../src/fleet/resources.ts";
import { holdSlot, LOADED_MS, runs, slotBox, start, toliArgs, until } from "./build-slot-fixture.ts";
import { type Sandbox, TOLI_BIN, withProject } from "./helpers.ts";

/** toli's rustc wrapper, cargo's RUSTC_WRAPPER for a cargo that bypasses the shim. */
const RUSTC_WRAPPER = resolve(import.meta.dir, "..", "bin", "shims", "toli-rustc-wrapper");

// Each test runs a real detached gate runner or git push beside a real slot holder, each step a bun start that a
// loaded machine can stretch past a minute.
setDefaultTimeout(2 * LOADED_MS);

/** No slot of its own and an uncapped compile-jobs value, as a jawan's push check could see. */
const UNCAPPED = { CARGO_BUILD_JOBS: "99", TOLI_BUILD_SLOT: "" };
/** The recipe's way to this checkout's CLI. */
const TOLI = `"${process.execPath}" "${TOLI_BIN}"`;

/** One build slot of three cargo jobs, project "app" declaring its heavy steps, and the file its cheap steps write. */
function heavyStepProject(): { box: Sandbox; dir: string; log: string; cheap: string } {
    const { box, log } = slotBox(1, 3);
    const dir = withProject(box, "app");
    box.ok(["project", "set", "app", "--slot-at-heavy-step", "yes", "--standing-push", "yes"]);
    return { box, dir, log, cheap: join(box.root, ".cheap-steps") };
}

function gateLogs(box: Sandbox): string {
    const dir = join(box.root, "state", "gates", "app");
    if (!existsSync(dir)) return "";
    return readdirSync(dir)
        .filter((name) => name.endsWith(".log"))
        .map((name) => readFileSync(join(dir, name), "utf8"))
        .join("");
}

const lines = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n") : []);
const waits = (text: string): number => text.split("waiting for a heavy-build slot (1 busy)").length - 1;

describe("a check that takes its heavy-build slot at its first heavy step", () => {
    test("a gate runs its cheap steps beside a busy slot, then holds one slot from its first heavy step to its end", async () => {
        const { box, log, cheap } = heavyStepProject();
        const recipe = [
            `echo guard >> ${cheap}`,
            `STUB_LABEL=h1 ${TOLI} build-slot -- cargo clippy`,
            `echo lint >> ${cheap}`,
            `STUB_LABEL=h2 STUB_SLEEP=150 ${TOLI} build-slot -- cargo test`,
        ].join(" && ");
        const holder = await holdSlot(box, log);
        const gate = box.toliAsync(["gate", "run", "app", "--recipe", recipe], { env: UNCAPPED });
        await until("the cheap step running beside the busy slot", () => lines(cheap).includes("guard"));
        await until("the first heavy step waiting for the busy slot", () => waits(gateLogs(box)) === 1);
        expect(runs(log).map((run) => run.label)).toEqual(["a"]);
        writeFileSync(`${log}.done-a`, "");
        expect((await holder.done).code).toBe(0);
        await until("the second heavy step", () => runs(log).some((run) => run.label === "h2"));
        // The slot stays the gate's between its heavy steps: a build arriving now waits for the gate's end.
        const other = start(box, toliArgs("build-slot", "--", "cargo", "build"), { STUB_LABEL: "b" });
        await until("the other build waiting for the gate's slot", () =>
            other.stderr.join("").includes("waiting for a heavy-build slot (1 busy)"),
        );
        writeFileSync(`${log}.done-h2`, "");
        const result = await gate;
        expect(result.code).toBe(0);
        expect((await other.done).code).toBe(0);
        const [a, h1, h2, b] = ["a", "h1", "h2", "b"].map((label) => runs(log).find((run) => run.label === label));
        expect(h1).toMatchObject({ slot: "1", jobs: "3", args: "clippy" });
        expect(h2).toMatchObject({ slot: "1", jobs: "3", args: "test" });
        expect(h1?.start).toBeGreaterThanOrEqual(a?.end ?? Number.NaN);
        expect(b?.start).toBeGreaterThanOrEqual(h2?.end ?? Number.NaN);
        expect(lines(cheap)).toEqual(["guard", "lint"]);
        expect(waits(gateLogs(box))).toBe(1);
    });

    test("a cheap step's failure fails the gate at once, without ever queueing for the busy slot", async () => {
        const { box, log, cheap } = heavyStepProject();
        const recipe = `echo guard >> ${cheap} && sh -c 'exit 3' && STUB_LABEL=h1 ${TOLI} build-slot -- cargo test`;
        const holder = await holdSlot(box, log);
        const result = await box.toliAsync(["gate", "run", "app", "--recipe", recipe], { env: UNCAPPED });
        expect(result.code).not.toBe(0);
        expect(gateLogs(box)).not.toContain("waiting for a heavy-build slot");
        // The holder never let go: the gate ended while the slot was still busy.
        expect(runs(log).map((run) => ({ label: run.label, ended: !Number.isNaN(run.end) }))).toEqual([
            { label: "a", ended: false },
        ]);
        expect(lines(cheap)).toEqual(["guard"]);
        writeFileSync(`${log}.done-a`, "");
        expect((await holder.done).code).toBe(0);
    });

    test("a gate waiting at its heavy step for longer than its stall minutes says so and is not stopped", async () => {
        const { box, log } = heavyStepProject();
        const minuteMs = 600;
        const recipe = `STUB_LABEL=h1 ${TOLI} build-slot -- cargo test`;
        const holder = await holdSlot(box, log);
        const gate = box.toliAsync(["gate", "run", "app", "--recipe", recipe, "--stall", "1"], {
            env: { ...UNCAPPED, TOLI_RUN_MINUTE_MS: String(minuteMs) },
        });
        await until("the heavy step waiting for the busy slot", () => waits(gateLogs(box)) === 1);
        // A line every third of the stall minutes keeps the gate alive: four of them span longer than its stall window.
        await until(
            "the wait outlasting the stall window",
            () => gateLogs(box).split("toli: still waiting for a heavy-build slot").length - 1 >= 4,
        );
        writeFileSync(`${log}.done-a`, "");
        expect((await holder.done).code).toBe(0);
        const result = await gate;
        expect(result.code).toBe(0);
        expect(runs(log).find((run) => run.label === "h1")).toMatchObject({ slot: "1", args: "test" });
    });

    // T3257: only cargo/Rust builds take a heavy-build slot, so a test runner's request in a gate's cheap phase returns
    // at once without asking the gate for its slot, and the gate finishes beside the busy slot.
    test("a test runner's slot request in such a gate takes no slot and never makes the gate wait", async () => {
        const { box, log, cheap } = heavyStepProject();
        // `build-slot --runner` is what toli's Node preload runs as a test runner starts (src/fleet/build-slots.ts).
        const recipe = `echo guard >> ${cheap} && echo "runner-slot=$(${TOLI} build-slot --runner $$)" >> ${cheap}`;
        const holder = await holdSlot(box, log);
        try {
            const gate = await box.toliAsync(["gate", "run", "app", "--recipe", recipe, "--stall", "1"], {
                env: { ...UNCAPPED, TOLI_RUN_MINUTE_MS: "600" },
            });
            expect(gate.code).toBe(0);
            expect(lines(cheap)).toEqual(["guard", "runner-slot="]);
            expect(gateLogs(box)).not.toContain("waiting for a heavy-build slot");
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        expect((await holder.done).code).toBe(0);
    });

    test("a push runs its hook's cheap steps beside a busy slot and takes one at its first heavy step", async () => {
        const { box, dir, log, cheap } = heavyStepProject();
        writeFileSync(
            join(dir, ".git", "hooks", "pre-push"),
            `#!/bin/sh\necho guard >> ${cheap}\nSTUB_LABEL=p ${TOLI} build-slot -- cargo test\n`,
            { mode: 0o755 },
        );
        const holder = await holdSlot(box, log);
        const push = box.toliAsync(["push", "app"], { env: UNCAPPED });
        await until("the hook's cheap step running beside the busy slot", () => lines(cheap).includes("guard"));
        const queue = join(box.root, "state", "build-slots", "queue");
        await until(
            "the hook's heavy step waiting in line",
            () => existsSync(queue) && readdirSync(queue).some((name) => name.endsWith(".wait")),
        );
        expect(runs(log).map((run) => run.label)).toEqual(["a"]);
        writeFileSync(`${log}.done-a`, "");
        expect((await holder.done).code).toBe(0);
        const result = await push;
        expect(result.code).toBe(0);
        expect(waits(result.stderr)).toBe(1);
        expect(runs(log).find((run) => run.label === "p")).toMatchObject({ slot: "1", jobs: "3", args: "test" });
    });

    // T643: a repo's pre-push hook ran its heavy step under its own idle watchdog, which reads only that step's output.
    // The step waited for the push's slot in silence (the push said it still waited on its own stderr, outside the
    // hook), so the watchdog stopped the hook as hung. The waiting step now says so on its own output.
    test("a hook's heavy step waiting for the push's slot says it still waits on its own output", async () => {
        const { box, dir, log } = heavyStepProject();
        const watched = join(box.root, ".watched-step");
        writeFileSync(
            join(dir, ".git", "hooks", "pre-push"),
            `#!/bin/sh\nSTUB_LABEL=p ${TOLI} build-slot -- cargo test > ${watched} 2>&1\n`,
            { mode: 0o755 },
        );
        const holder = await holdSlot(box, log);
        const push = box.toliAsync(["push", "app"], { env: { ...UNCAPPED, TOLI_RUN_MINUTE_MS: "600" } });
        try {
            await until(
                "the waiting step's own output saying it still waits",
                () =>
                    existsSync(watched) &&
                    readFileSync(watched, "utf8").split("toli: still waiting for a heavy-build slot (1 busy)").length -
                        1 >=
                        2,
            );
        } finally {
            writeFileSync(`${log}.done-a`, "");
        }
        expect((await holder.done).code).toBe(0);
        const result = await push;
        expect(result.code).toBe(0);
        expect(runs(log).find((run) => run.label === "p")).toMatchObject({ slot: "1", args: "test" });
    });

    // T982: a push held its slot from its first heavy step through the hook's idle phases (waiting on a watchdog, `git
    // push` talking to the remote) while builds queued behind it. Once its steps run nothing for the idle window it
    // gives the slot back, and its next heavy step takes one again.
    test("a push gives its slot back while its hook runs nothing, and its next heavy step takes one again", async () => {
        const { box, dir, log, cheap } = heavyStepProject();
        const go = join(box.root, ".go");
        writeFileSync(
            join(dir, ".git", "hooks", "pre-push"),
            [
                "#!/bin/sh",
                `STUB_LABEL=p ${TOLI} build-slot -- cargo test`,
                `echo idle >> ${cheap}`,
                `until [ -e "${go}" ]; do sleep 0.3; done`,
                `STUB_LABEL=q ${TOLI} build-slot -- cargo test`,
                "",
            ].join("\n"),
            { mode: 0o755 },
        );
        const busy = (): number | undefined => {
            const resources: Resources = JSON.parse(box.ok(["resources", "--json"]));
            return resources.buildSlotsBusy;
        };
        // The fixture's empty process table: nothing in the hook's tree runs, so the idle window alone decides.
        const push = box.toliAsync(["push", "app"], { env: { ...UNCAPPED, TOLI_SLOT_IDLE_MS: "1000" } });
        try {
            await until("the hook idle after its first heavy step", () => lines(cheap).includes("idle"));
            expect(runs(log).map((run) => run.label)).toEqual(["p"]);
            await until("the idle push's slot freed", () => busy() === 0);
        } finally {
            writeFileSync(go, "");
        }
        const result = await push;
        expect(result.code).toBe(0);
        expect(runs(log).map((run) => [run.label, run.slot])).toEqual([
            ["p", "1"],
            ["q", "1"],
        ]);
    });

    // T2408: a push whose hook skips its gate on a sealed pass queued for a slot again after a 64-minute gate, only to
    // run its cheap steps. A hook that declares it takes its slot at its first heavy step decides that after its seal
    // check; the project itself keeps one slot for its gates' whole run.
    describe("a hook declaring `# toli-push-slot-at-heavy-step`, in a project without the setting", () => {
        /** One busy slot, project "app" and a hook that skips its gate on a sealed pass, else runs it in a slot. */
        function sealedHookProject(): { box: Sandbox; dir: string; log: string; cheap: string } {
            const { box, log } = slotBox(1, 3);
            const dir = withProject(box, "app");
            box.ok(["project", "set", "app", "--standing-push", "yes"]);
            const cheap = join(box.root, ".cheap-steps");
            writeFileSync(
                join(dir, ".git", "hooks", "pre-push"),
                [
                    "#!/bin/sh",
                    "# toli-push-slot-at-heavy-step",
                    `echo guard >> ${cheap}`,
                    `if ${TOLI} gate check app --sha "$(git rev-parse HEAD)" --recipe 'cargo test' >/dev/null 2>&1; then`,
                    `    echo sealed >> ${cheap}`,
                    "    exit 0",
                    "fi",
                    `STUB_LABEL=p ${TOLI} build-slot -- cargo test`,
                    "",
                ].join("\n"),
                { mode: 0o755 },
            );
            return { box, dir, log, cheap };
        }

        test("a push whose hook takes the sealed pass ends beside the busy slot without queueing", async () => {
            const { box, log, cheap } = sealedHookProject();
            box.ok(["gate", "run", "app", "--recipe", "cargo test"], { env: { ...UNCAPPED, STUB_LABEL: "g" } });
            const holder = await holdSlot(box, log);
            let ended = false;
            const push = box.toliAsync(["push", "app"], { env: UNCAPPED }).finally(() => {
                ended = true;
            });
            await until("the sealed push ending while the slot is still busy", () => ended);
            const result = await push;
            expect(result.code).toBe(0);
            expect(result.stderr).toContain("takes a heavy-build slot only at its first heavy step");
            expect(result.stderr).not.toContain("waiting for a heavy-build slot");
            expect(lines(cheap)).toEqual(["guard", "sealed"]);
            expect(runs(log).map((run) => run.label)).toEqual(["g", "a"]);
            writeFileSync(`${log}.done-a`, "");
            expect((await holder.done).code).toBe(0);
        });

        test("a push whose tree has no sealed pass still takes the slot for the gate its hook runs", async () => {
            const { box, log, cheap } = sealedHookProject();
            const holder = await holdSlot(box, log);
            const push = box.toliAsync(["push", "app"], { env: UNCAPPED });
            const queue = join(box.root, "state", "build-slots", "queue");
            await until(
                "the hook's gate step waiting in line for the busy slot",
                () => existsSync(queue) && readdirSync(queue).some((name) => name.endsWith(".wait")),
            );
            expect(lines(cheap)).toEqual(["guard"]);
            expect(runs(log).map((run) => run.label)).toEqual(["a"]);
            writeFileSync(`${log}.done-a`, "");
            expect((await holder.done).code).toBe(0);
            const result = await push;
            expect(result.code).toBe(0);
            expect(waits(result.stderr)).toBe(1);
            expect(runs(log).find((run) => run.label === "p")).toMatchObject({ slot: "1", jobs: "3", args: "test" });
        });
    });

    // T2257 round 2: a cargo that bypassed the shim reached the run's slot through the rustc wrapper's probe, but its
    // crate compilations found no slot (no TOLI_BUILD_SLOT, no cargo-<pid>.held) and ran outside the slot's job pool.
    test("a cargo that bypasses the shim in such a gate compiles in the run's slot's job pool", async () => {
        const { box, log } = heavyStepProject();
        const bin = join(box.root, ".cargo", "bin");
        mkdirSync(bin, { recursive: true });
        const compiled = join(box.root, ".compiled");
        const rustc = join(bin, "rustc");
        writeFileSync(
            rustc,
            `#!/bin/sh\n[ "$1" = -vV ] && { echo "rustc 1.90.0 (fake)"; exit 0; }\necho "job=\${TOLI_BUILD_JOB:-none}" >> ${compiled}\n`,
        );
        chmodSync(rustc, 0o755);
        // As cargo does: the `rustc -vV` probe through RUSTC_WRAPPER first, then each crate through it.
        const cargo = join(bin, "cargo");
        writeFileSync(
            cargo,
            `#!/bin/sh\n"$RUSTC_WRAPPER" ${rustc} -vV >/dev/null || exit 1\n"$RUSTC_WRAPPER" ${rustc} --crate-name demo src/lib.rs\n`,
        );
        chmodSync(cargo, 0o755);
        const holder = await holdSlot(box, log);
        const gate = box.toliAsync(["gate", "run", "app", "--recipe", `${cargo} build`], {
            env: { ...UNCAPPED, RUSTC_WRAPPER, TOLI_RUSTC_WRAPPER_NEXT: "" },
        });
        await until("the cargo's probe waiting for the busy slot", () => waits(gateLogs(box)) >= 1);
        writeFileSync(`${log}.done-a`, "");
        expect((await holder.done).code).toBe(0);
        expect((await gate).code).toBe(0);
        expect(lines(compiled)).toEqual([`job=${join(box.root, "state", "build-slots", "jobs-1", "1")}`]);
    });

    // T2257 follow-up: the held file used to stay until the run ended, so a later process given the exited cargo's pid
    // would have ridden the run's slot; it now goes once that cargo exits.
    test("a bypassing cargo's held record goes once that cargo exits, while the check still runs", async () => {
        const { box } = heavyStepProject();
        const bin = join(box.root, ".cargo", "bin");
        mkdirSync(bin, { recursive: true });
        const seen = join(box.root, ".seen");
        const pidFile = join(box.root, ".cargo-pid");
        const slots = join(box.root, "state", "build-slots");
        const rustc = join(bin, "rustc");
        writeFileSync(rustc, '#!/bin/sh\necho "rustc 1.90.0 (fake)"\n');
        chmodSync(rustc, 0o755);
        const cargo = join(bin, "cargo");
        writeFileSync(
            cargo,
            [
                "#!/bin/sh",
                `"$RUSTC_WRAPPER" ${rustc} -vV >/dev/null || exit 1`,
                `echo $$ > ${pidFile}`,
                `[ -e ${slots}/cargo-$$.held ] && echo held >> ${seen}`,
                "",
            ].join("\n"),
        );
        chmodSync(cargo, 0o755);
        // After the cargo exits the recipe waits up to 10 s for its held record to go; the run lasts until then.
        const recipe = [
            `${cargo} build`,
            `held=${slots}/cargo-$(cat ${pidFile}).held`,
            'n=0; while [ -e "$held" ] && [ "$n" -lt 100 ]; do sleep 0.1; n=$((n + 1)); done',
            `[ -e "$held" ] || echo gone >> ${seen}`,
        ].join("; ");
        const result = await box.toliAsync(["gate", "run", "app", "--recipe", recipe], {
            env: { ...UNCAPPED, RUSTC_WRAPPER, TOLI_RUSTC_WRAPPER_NEXT: "" },
        });
        expect(result.code).toBe(0);
        expect(lines(seen)).toEqual(["held", "gone"]);
    });

    // T2257 follow-up: before T2257 the gate's whole recipe ran with the slot's Node heap cap; a deferred check's
    // steps (a test runner among them) lost it.
    test("a check run without a slot still gives its steps the Node heap cap", async () => {
        const { box } = heavyStepProject();
        const seen = join(box.root, ".node-options");
        const result = await box.toliAsync(
            ["gate", "run", "app", "--recipe", `echo "\${NODE_OPTIONS:-none}" >> ${seen}`],
            { env: { ...UNCAPPED, NODE_OPTIONS: "--no-warnings" } },
        );
        expect(result.code).toBe(0);
        expect(lines(seen)).toHaveLength(1);
        expect(lines(seen)[0]).toMatch(/^--no-warnings --max-old-space-size=\d+$/);
    });
});
