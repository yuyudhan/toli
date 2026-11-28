// The "broker down" alert (docs/sardars.md "Auth broker down"). While omp's auth broker is unreachable on this machine
// (src/harness/broker.ts), the tick posts one inbox item for the outage, forwarded to the coordinator on a worker, and
// never repeats it while the outage lasts; the first omp run that gets past startup ends the outage, so the next one
// alerts again.
import { loadMachine } from "../core/config.ts";
import { now, stamp } from "../core/util.ts";
import { brokerText, claimBrokerAlert } from "../harness/broker.ts";
import { notify } from "../jobs/outbox.ts";

/** The tick's step: post the current outage's alert when it has none yet. Returns the line to log, or null. */
export function alertBrokerDown(): string | null {
    const at = now();
    const outage = claimBrokerAlert(at);
    if (outage === null) return null;
    const machine = loadMachine();
    const title = `broker down on ${machine.name}`;
    const body = [
        `omp on ${machine.name} cannot start: ${brokerText(outage, at)}.`,
        "",
        "Until the broker answers, this machine's headless lead turns, scheduled jobs and jawan runs wait and retry on their own (not counted as runs). Bring the auth broker back (or the machine and tunnel it runs on); this alert is posted once per outage.",
    ].join("\n");
    notify(machine, title, body, `broker-${machine.name}-${stamp(at)}`);
    return `${title}: alert posted`;
}
