// `bin/toli fleet start [--session <s>] [--window <w>] [--harness <h>] [--key <key>] [--message "<text>"]
// [--attach "<shell command>"] [--os Linux|Darwin]`: after a reboot, start the lead in tmux on every other fleet
// machine where none runs (a machine whose lead already runs in tmux is never touched): a detached tmux session (or a
// new window in an existing one) in the toli root running the harness, optionally a terminal attached to it
// (`--attach`, run on that machine, e.g. a terminal emulator on a desktop workspace), and the first message typed and
// submitted with the harness's submit key (SPECS submitKey; omp: Ctrl+S, never Enter, T1960, T2086; `--key`
// overrides) once the harness has drawn its status bar: a bar line below the shell's echo of the harness command,
// since a powerline prompt draws one too and keys typed before the harness is up land unsent in its editor (T2086).
// A harness that exits back to the shell (omp could not reach its sign-in service at boot) gets nothing typed: that
// machine's line says the shell is in front (T4600).
// The HTTPS peer listener is the lead service's (src/peer/supervise.ts ensureListener): a second supervisor fights it
// for the listener lock (T1946).
import { Args } from "../core/args.ts";
import { out, printJson, shellQuote, ToliError } from "../core/util.ts";
import { type Harness, parseHarness, SPECS } from "../harness/harness.ts";
import { LEAD_PANES_SH, runOnFleet, type ScriptOutcome, TYPE_INTO_LEAD_SH } from "./machine-script.ts";

/** How long the first message's submit key is pressed again while the harness keeps it in its input. */
const SUBMIT_SECONDS = 60;
/** Waiting for an attached client (60 s), the harness (90 s) and the first message to go in (60 s). */
const START_CAP_MS = 240_000;

export type StartOptions = {
    session: string;
    window: string;
    harness: Harness;
    /** Null: the harness's submit key. */
    key: string | null;
    message: string | null;
    attach: string | null;
    os: string | null;
};

/** The script each machine runs. */
export function startScript(options: StartOptions): string {
    const target = `${options.session}:${options.window}`;
    return `${LEAD_PANES_SH}${TYPE_INTO_LEAD_SH}
want=${shellQuote(options.os ?? "")}
if [ -n "$want" ] && [ "$(uname -s)" != "$want" ]; then echo "@@skip $(uname -s)"; exit 0; fi
session=${shellQuote(options.session)}; target=${shellQuote(target)}
running=$(lead_panes | head -n 1)
if [ -n "$running" ]; then
  echo "@@running $(printf '%s' "$running" | cut -d'|' -f2- | tr '|' ' ')"
elif ! command -v tmux >/dev/null 2>&1; then
  echo "@@failed no tmux here"
else
  if tmux has-session -t "$session" 2>/dev/null; then
    tmux new-window -t "$session" -n ${shellQuote(options.window)} -c "$PWD"
  else
    tmux new-session -d -s "$session" -n ${shellQuote(options.window)} -c "$PWD" -x 200 -y 50
  fi
  ${
      options.attach === null
          ? ":"
          : `(${options.attach}) >/dev/null 2>&1
  for _ in $(seq 1 30); do [ "$(tmux list-clients -t "$session" 2>/dev/null | wc -l)" -gt 0 ] && break; sleep 2; done`
  }
  tmux send-keys -t "$target" ${shellQuote(SPECS[options.harness].binary)} Enter
  ready=0
  for _ in $(seq 1 45); do
    sleep 2
    pane_shell "$target" >/dev/null && break
    harness_drawn "$target" ${shellQuote(SPECS[options.harness].binary)} && ready=$((ready + 1))
    [ "$ready" -ge 2 ] && break
  done
  shell=$(pane_shell "$target")
  if [ -n "$shell" ]; then
    echo "@@failed ${SPECS[options.harness].binary} is not running in $target: the shell $shell is in front, so nothing was typed"
  elif [ "$ready" -lt 2 ]; then
    echo "@@failed ${SPECS[options.harness].binary} drew no status bar in 90 s in $target"
  else
    ${
        options.message === null
            ? `echo "@@started $target"`
            : `sleep 3
    submit_text "$target" ${shellQuote(options.key ?? SPECS[options.harness].submitKey)} ${shellQuote(options.message)} $(( $(date +%s) + ${SUBMIT_SECONDS} ))
    case $? in
      0) echo "@@started $target" ;;
      2) echo "@@failed ${SPECS[options.harness].binary} exited in $target: the shell $(pane_shell "$target") is in front, so the first message was not sent" ;;
      *) echo "@@failed started in $target, but the first message still sits in its input after ${SUBMIT_SECONDS} s" ;;
    esac`
    }
  fi
fi`;
}

export type StartResult = { machine: string; lead: string };

/** One machine's result from its script's sections. */
export function startResult(outcome: ScriptOutcome): StartResult {
    if (!outcome.ok) return { machine: outcome.machine, lead: `unreachable: ${outcome.reason}` };
    const lead = outcome.sections.find((entry) => ["skip", "running", "started", "failed"].includes(entry.name));
    const leadText =
        lead === undefined
            ? "no answer"
            : { skip: "skipped", running: "already running", started: "started", failed: "failed" }[lead.name] +
              (lead.arg === "" ? "" : `: ${lead.arg}`);
    return { machine: outcome.machine, lead: leadText };
}

/** `toli fleet start ...`. */
export async function startCommand(argv: string[]): Promise<number> {
    const args = new Args(argv, {
        booleans: ["json"],
        values: ["session", "window", "harness", "key", "message", "attach", "os"],
    });
    args.maxPositional(0);
    const session = args.str("session") ?? "toli";
    const window = args.str("window") ?? "lead";
    if (!/^[A-Za-z0-9_.-]+$/.test(session) || !/^[A-Za-z0-9_.-]+$/.test(window))
        throw new ToliError("--session and --window take letters, digits, '.', '_' and '-'");
    const options: StartOptions = {
        session,
        window,
        harness: parseHarness(args.str("harness") ?? "omp"),
        key: args.str("key") ?? null,
        message: args.str("message") ?? null,
        attach: args.str("attach") ?? null,
        os: args.str("os") ?? null,
    };
    const results = (await runOnFleet(startScript(options), { withSelf: false, capMs: START_CAP_MS })).map(startResult);
    if (args.bool("json")) printJson(results);
    else for (const result of results) out(`${result.machine}: lead ${result.lead}`);
    return results.some((result) => result.lead.startsWith("failed")) ? 1 : 0;
}
