// `bin/toli ledger`: this machine's release ledger (docs/fleet.md "Release ledgers"), the ticket keys a release rail
// recorded as built, bundled, verified or released, kept in data/ledger.json. It travels with the queue in
// `resources --json` (`queue.ledger`, src/fleet/placement-local.ts), so `pick` and `delegate` on every machine refuse
// to place a ticket a rail already holds (src/fleet/placement.ts ledgeredOf), and a work finder reads every machine's
// ledger with `ledger list --fleet` or asks about keys with `ledger check`. Each lead records only its own machine's.
import { Args } from "../core/args.ts";
import { now, out, printJson, requireName, ToliError } from "../core/util.ts";
import { fleetStatus } from "./fleet-probe.ts";
import {
    fleetLedgers,
    isTicketKey,
    LEDGER_STATES,
    type LedgerEntry,
    type LedgerState,
    ledgeredOf,
    ledgeredText,
    type MachineLedger,
} from "./placement.ts";
import { loadLedger, updateLedger } from "./placement-local.ts";

const USAGE = [
    "usage: toli ledger add <project> <KEY>... --state built|bundled|verified|released [--release <r>] [--task <id>]",
    "       toli ledger remove <KEY>... | list [--fleet] [--json] | check <KEY>... [--verify] [--json]",
].join("\n");

function parseKeys(given: readonly string[]): string[] {
    if (given.length === 0) throw new ToliError(USAGE);
    return given.map((key) => {
        const upper = key.toUpperCase();
        if (!isTicketKey(upper)) throw new ToliError(`"${key}" is not a ticket key such as ABC-123`);
        return upper;
    });
}

function parseState(value: string | undefined): LedgerState {
    const state = LEDGER_STATES.find((known) => known === value);
    if (state === undefined) throw new ToliError(`--state must be one of ${LEDGER_STATES.join(", ")}`);
    return state;
}

/** `ABC-123 app released in 4.2 (m7/T623) at <time>`. */
function entryLine(entry: LedgerEntry): string {
    const release = entry.release === undefined ? "" : ` in ${entry.release}`;
    const task = entry.task === undefined ? "" : ` (${entry.task})`;
    return `${entry.key} ${entry.project} ${entry.state}${release}${task} at ${entry.at}`;
}

/** Every reachable machine's ledger, and the machines that could not be read (their ledgers are unknown). */
async function readFleetLedgers(): Promise<{ ledgers: MachineLedger[]; unread: string[] }> {
    const entries = await fleetStatus();
    return {
        ledgers: fleetLedgers(entries),
        unread: entries.filter((entry) => entry.resources === null).map((entry) => entry.machine),
    };
}

function unreadLine(unread: readonly string[]): string | null {
    return unread.length === 0 ? null : `not read (unreachable, their ledgers unknown): ${unread.join(", ")}`;
}

/**
 * `ledger add <project> <KEY>... --state <s> [--release <r>] [--task <id>]` records keys (a key already there is
 * replaced: it moved on); `remove` drops them; `list [--fleet]` shows this machine's ledger or every machine's;
 * `check <KEY>... [--verify]` asks the whole fleet and exits 2 when any key is ledgered (`--verify`: for verify work,
 * which still goes for a key only built or bundled).
 */
export async function ledgerCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, { values: ["state", "release", "task"], booleans: ["json", "fleet", "verify"] });
    const [action, ...rest] = args.positional;
    if (action === "add") {
        const project = requireName("project", rest[0] ?? "");
        const keys = parseKeys(rest.slice(1));
        const state = parseState(args.str("state"));
        const release = args.str("release");
        const task = args.str("task");
        const at = now().toISOString();
        const added = keys.map(
            (key): LedgerEntry => ({
                key,
                project,
                state,
                ...(release === undefined ? {} : { release }),
                ...(task === undefined ? {} : { task }),
                at,
            }),
        );
        updateLedger((entries) => [...entries.filter((entry) => !keys.includes(entry.key)), ...added]);
        for (const entry of added) out(`ledgered ${entryLine(entry)}`);
        return 0;
    }
    if (action === "remove") {
        const keys = parseKeys(rest);
        let removed: string[] = [];
        updateLedger((entries) => {
            removed = entries.filter((entry) => keys.includes(entry.key)).map((entry) => entry.key);
            return entries.filter((entry) => !keys.includes(entry.key));
        });
        const missing = keys.filter((key) => !removed.includes(key));
        if (removed.length > 0) out(`removed ${removed.join(", ")}`);
        if (missing.length > 0) out(`not in the ledger: ${missing.join(", ")}`);
        return 0;
    }
    if (action === "list") {
        args.maxPositional(1);
        if (!args.bool("fleet")) {
            const entries = loadLedger();
            if (args.bool("json")) printJson(entries);
            else out(entries.length === 0 ? "the release ledger is empty" : entries.map(entryLine).join("\n"));
            return 0;
        }
        const fleet = await readFleetLedgers();
        if (args.bool("json")) {
            printJson(fleet);
            return 0;
        }
        const lines = fleet.ledgers.flatMap(({ machine, ledger }) => [
            `${machine}:`,
            ...ledger.map((entry) => `  ${entryLine(entry)}`),
        ]);
        const unread = unreadLine(fleet.unread);
        out(
            [
                ...(lines.length === 0 ? ["no machine keeps a release ledger"] : lines),
                ...(unread === null ? [] : [unread]),
            ].join("\n"),
        );
        return 0;
    }
    if (action === "check") {
        const keys = parseKeys(rest);
        const verify = args.bool("verify");
        const fleet = await readFleetLedgers();
        const hits = keys.flatMap((key) => {
            const hit = ledgeredOf(fleet.ledgers, [key], verify);
            return hit === null ? [] : [hit];
        });
        const free = keys.filter((key) => !hits.some((hit) => hit.entry.key === key));
        if (args.bool("json")) printJson({ ledgered: hits, free, unread: fleet.unread });
        else {
            const unread = unreadLine(fleet.unread);
            out(
                [
                    ...hits.map((hit) => `ledgered: ${ledgeredText(hit)}`),
                    ...(free.length === 0 ? [] : [`not ledgered: ${free.join(", ")}`]),
                    ...(unread === null ? [] : [unread]),
                ].join("\n"),
            );
        }
        return hits.length > 0 ? 2 : 0;
    }
    throw new ToliError(USAGE);
}
