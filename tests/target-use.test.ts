import { describe, expect, test } from "bun:test";
import { type ProcessUse, type SlotPlace, targetUse } from "../src/fleet/target-use.ts";

describe("a build tool whose working directory cannot be read", () => {
    // Linux hides /proc/<pid>/cwd of a process whose group differs from the reader's (a lead tree run under docker's
    // group); ps still shows its command line and parent.
    const SHOP = "/x/projects/shop/target";
    const LEDGER = "/x/projects/ledger/target";
    const HELD = "just (pid 3378130) runs where it cannot be seen, started in /x/projects/shop";
    const just: ProcessUse = {
        pid: "3378130",
        ppid: "15331",
        args: "just test crate route-finish",
        files: [],
        cwd: null,
        uninspected: true,
    };

    /** What targetUse says about `target` on a machine running only `processes`, with heavy-build `slots` held. */
    function use(target: string, processes: ProcessUse[], slots: SlotPlace[] = []): string | null {
        return targetUse(
            target,
            () => processes,
            () => [],
            () => slots,
        );
    }

    test("an ancestor's --cwd places it: it holds that project's target and not another's", () => {
        const omp: ProcessUse = {
            pid: "15331",
            ppid: "15322",
            args: "omp --cwd /x/projects/shop",
            files: [],
            cwd: null,
        };
        const table = [omp, just];
        expect(use(SHOP, table)).toBe(HELD);
        expect(use(LEDGER, table)).toBeNull();
    });

    test("a relative --cwd is taken from where the ancestor's own parent runs", () => {
        const omp: ProcessUse = { pid: "15331", ppid: "15322", args: "omp --cwd projects/shop", files: [], cwd: null };
        const shell: ProcessUse = { pid: "15322", ppid: "1", args: "-bash", files: [], cwd: "/x" };
        const table = [shell, omp, just];
        expect(use(SHOP, table)).toBe(HELD);
        expect(use(LEDGER, table)).toBeNull();
    });

    test("a heavy-build slot an ancestor holds places it when no ancestor tells where it runs", () => {
        const holder: ProcessUse = { pid: "15331", ppid: "1", args: "toli build shop", files: [], cwd: null };
        const slots = [{ pid: "15331", cwd: "/x/projects/shop" }];
        expect(use(SHOP, [holder, just], slots)).toBe(HELD);
        expect(use(LEDGER, [holder, just], slots)).toBeNull();
    });

    test("with nothing to place it, or only / to go by, it still holds every target", () => {
        const orphan: ProcessUse = { ...just, ppid: "1" };
        const rooted: ProcessUse = { pid: "15331", ppid: "1", args: "omp", files: [], cwd: "/" };
        for (const table of [[orphan], [rooted, just]]) {
            for (const target of [SHOP, LEDGER])
                expect(use(target, table)).toBe("just (pid 3378130) runs where it cannot be seen");
        }
    });
});
