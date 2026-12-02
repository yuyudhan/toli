// A scheduled job's headless run keeps a Mac awake while it runs (T4663: a coordinator slept 1 h 45 m with jobs
// mid-run and lost their API connections). `caffeinate -i -s -w <toli pid>`: no idle sleep, no system sleep on AC
// power, and the assertion ends with this toli even when it is killed. Other platforms hold nothing. Details:
// docs/jobs.md.
import { platform, warn } from "../core/util.ts";

/** Hold a sleep assertion until the returned release is called; a no-op off macOS or without `caffeinate`. */
export function holdAwake(): () => void {
    if (platform() !== "darwin") return () => {};
    const caffeinate = Bun.which("caffeinate", { PATH: process.env.PATH ?? "" });
    if (!caffeinate) {
        warn("caffeinate not found: this job run holds no sleep assertion");
        return () => {};
    }
    const child = Bun.spawn([caffeinate, "-i", "-s", "-w", String(process.pid)], {
        env: process.env,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
    });
    child.unref();
    return () => child.kill();
}
