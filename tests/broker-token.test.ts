// A new machine whose setup did not bring omp's auth-broker token over: the services' headless omp fails with
// "no bearer token" after the first boot, so `schedule install` (and `lead install`) say so while installing.
import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox, withSystemd } from "./helpers.ts";

describe("omp auth-broker token on install", () => {
    test("install with a broker URL but no broker token warns how to bring omp's token over", () => {
        const box = sandbox();
        const systemd = withSystemd(box);
        const home = join(box.root, "home");
        const env = { ...systemd.env, HOME: home, PI_CONFIG_DIR: "", OMP_AUTH_BROKER_URL: "http://broker:1" };
        const missing = box.toli(["schedule", "install"], { env });
        expect(missing.code).toBe(0);
        expect(missing.stderr).toContain(
            `omp has no broker token here (no OMP_AUTH_BROKER_TOKEN, no ${home}/.omp/auth-broker.token)`,
        );
        mkdirSync(join(home, ".omp"), { recursive: true });
        writeFileSync(join(home, ".omp", "auth-broker.token"), "t", { mode: 0o600 });
        expect(box.toli(["schedule", "install"], { env }).stderr).not.toContain("broker token");
        const withToken = { ...env, HOME: join(box.root, "empty"), OMP_AUTH_BROKER_TOKEN: "t" };
        expect(box.toli(["schedule", "install"], { env: withToken }).stderr).not.toContain("broker token");
    });
});
