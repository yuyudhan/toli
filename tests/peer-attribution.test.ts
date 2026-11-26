// Who a security step is logged as (docs/peers.md "Who may act"): the owner only at their own terminal. A step run in
// an exec for another machine, a jawan's task or the Sardar's turn is never logged as the owner's, and an owner-only
// hold is answered on this machine alone, never from another machine.
import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "./helpers.ts";
import { type PeerBox, peerBox, pin, sender } from "./peer-fixture.ts";

function peerLog(box: Sandbox): string {
    return readFileSync(join(box.root, "logs", "peer.log"), "utf8");
}

function withCoordinator(): PeerBox {
    const recv = peerBox("box");
    pin(recv.box, [{ name: "coord", identity: sender() }]);
    return recv;
}

describe("who a peer step is logged as", () => {
    test("the owner, by default, at a terminal outside any agent run", () => {
        const recv = withCoordinator();
        recv.box.ok(["peer", "allow", "coord", "introduce"]);
        expect(peerLog(recv.box)).toContain("allowed coord introduce by the owner: (no reason given)");
    });

    test("an exec for another machine is the Sardar acting for it, never the owner", () => {
        const recv = withCoordinator();
        const env = { TOLI_ISSUED_BY: "coord" };
        const owner = recv.box.toli(["peer", "allow", "coord", "introduce", "--by", "owner", "--why", "introducer"], {
            env,
        });
        expect(owner.code).toBe(1);
        expect(owner.stderr).toContain("--by owner refused: this runs in an exec for coord");
        expect(owner.stderr).toContain("--owner-only");
        const silent = recv.box.toli(["peer", "allow", "coord", "introduce"], { env });
        expect(silent.code).toBe(1);
        expect(silent.stderr).toContain("the Sardar must say why");
        recv.box.ok(["peer", "allow", "coord", "introduce", "--why", "fleet introducer"], { env });
        const log = peerLog(recv.box);
        expect(log).toContain("allowed coord introduce by the sardar for coord's exec: fleet introducer");
        expect(log).not.toContain("by the owner");
    });

    test("a jawan's task and the Sardar's turn cannot claim the owner either", () => {
        const recv = withCoordinator();
        for (const env of [{ TOLI_TASK: "T1" }, { TOLI_LEAD_TURN: "1" }]) {
            const owner = recv.box.toli(["peer", "deny", "coord", "talk", "--by", "owner", "--why", "x"], { env });
            expect(owner.code).toBe(1);
            expect(owner.stderr).toContain("--by owner refused");
        }
        recv.box.ok(["peer", "deny", "coord", "talk", "--why", "asked in T1"], { env: { TOLI_TASK: "T1" } });
        const log = peerLog(recv.box);
        expect(log).toContain("denied coord talk by the sardar: asked in T1");
        expect(log).not.toContain("by the owner");
    });
});

type NeedItem = { id: string; ownerOnly: boolean };
type Needs = { groups: Array<{ items: NeedItem[] }> };

function heldBox(): Sandbox {
    const box = sandbox();
    box.ok(["init", "--name", "m1", "--role", "coordinator"]);
    mkdirSync(join(box.root, "data"), { recursive: true });
    writeFileSync(
        join(box.root, "data", "projects.json"),
        JSON.stringify({
            projects: [
                {
                    name: "alpha",
                    url: "https://example.invalid/alpha.git",
                    mode: "commit",
                    addedAt: "2026-01-01T00:00:00Z",
                    workspace: "same-branch",
                },
            ],
        }),
    );
    box.ok(["task", "add", "alpha", "let coord introduce machines here"]);
    return box;
}

const HOLD = ["--question", "let coord introduce here?", "--option", "yes => allow it", "--option", "no => keep it"];

describe("owner-only holds", () => {
    test("are marked in needs, never reversible, and refuse another machine's answer", () => {
        const box = heldBox();
        const reversible = box.toli([
            "task",
            "hold",
            "T1",
            "--owner-only",
            ...HOLD,
            "--recommend",
            "1",
            "--reversible",
        ]);
        expect(reversible.code).toBe(1);
        expect(reversible.stderr).toContain("--owner-only");
        box.ok(["task", "hold", "T1", "--owner-only", ...HOLD]);
        const needs = JSON.parse(box.ok(["needs", "--json"])) as Needs;
        expect(needs.groups.flatMap((group) => group.items)).toEqual([
            expect.objectContaining({ id: "T1", ownerOnly: true }),
        ]);
        expect(box.ok(["needs"])).toContain("owner only");
        // Even the machine that delegated the task, which may answer its other holds, cannot answer this one.
        const file = join(box.root, "data", "backlog.json");
        const backlog = JSON.parse(readFileSync(file, "utf8")) as { tasks: Array<Record<string, unknown>> };
        Object.assign(backlog.tasks[0] ?? {}, {
            delegatedBy: { machine: "m2", id: "m2-1", at: "2026-01-01T00:00:00Z" },
        });
        writeFileSync(file, JSON.stringify(backlog));
        const remote = box.toli(["task", "answer", "T1", "yes", "--from", "m2"]);
        expect(remote.code).toBe(1);
        expect(remote.stderr).toContain("owner-only");
        expect(box.ok(["task", "answer", "T1", "no"])).toContain("T1");
        // Re-holding without the flag clears it.
        box.ok(["task", "hold", "T1", ...HOLD]);
        const again = JSON.parse(box.ok(["needs", "--json"])) as Needs;
        expect(again.groups.flatMap((group) => group.items)[0]?.ownerOnly).toBe(false);
    });
});
