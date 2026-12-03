import { describe, expect, test } from "bun:test";
import { jawanEnv } from "../src/jawans/env.ts";

describe("jawan environment", () => {
    test("never points tmux at the user's server: TMUX and TMUX_PANE are dropped (T4906)", () => {
        const lead = { PATH: "/bin", TMUX: "/private/tmp/tmux-501/default,4242,0", TMUX_PANE: "%3" };
        for (const liveStack of [false, true]) {
            const env = jawanEnv({ ...lead }, "r1", 4, liveStack);
            expect(Object.keys(env).filter((name) => name.startsWith("TMUX"))).toEqual([]);
        }
    });
});
