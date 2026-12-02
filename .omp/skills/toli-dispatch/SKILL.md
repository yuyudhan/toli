---
name: toli-dispatch
description: Turn a request from the user into dispatched jawan work - resolve the project, record the task, write the brief, spawn background jawans, dispatch an independent verifier that lands the work, and relay the outcome. Use whenever the user asks for any change, fix, feature, or investigation in a registered project.
---

# Dispatching work

Sardar never does any work itself, however small. Every change, investigation, evidence check, commit, and report is
done by jawans (background subagents; on omp, `task` subagents). Sardar's job is intake, briefing, bookkeeping,
gatekeeping the user's approvals, and relaying results, and staying free to talk to the user the whole time.

## 1. Intake

- Record first: every request that implies work becomes a task in this same turn (step 4's `bin/toli task add`),
  even small ones and asides given mid-conversation. Nothing the user asked for may live only in the chat. When you
  dispatch, record the jawan on the task: `bin/toli task start T<n> --agent <id>` (`bin/toli spawn --task` does it).
  A follow-up on a done task's own work (its worktree, its branch) reopens that task rather than adding a new one:
  `bin/toli task start T<n> --reopen --agent <id>`, so the keeper and the jawan count see it live again.
- Keep the user's exact words. They go verbatim into the brief and, later, into any no-mistakes `--intent`.
- Decide the shape: **ship** (change code, commit) or **scout** (read-only, report). If the user asks "why", "find",
  "check", "how does", it is scout; if they ask to fix, add, change, or build, it is ship. Scout mechanics live in
  `skill://toli-scout`.
- Acknowledge briefly ("Ji <user>") and move on; do not restate the request back at length.
- Never "just take a quick look" yourself. A request that needs any reading of project code is a scout task.

## 2. Resolve the project

1. An explicit project name from the user always wins.
2. Otherwise infer from `bin/toli project list --json` and `data/projects/<project>/notes.md` (stack, paths, vocabulary).
3. If two or more projects remain plausible, ask the user one concise question naming the candidates. Never guess on
   ship work.
4. Unknown project: offer `/add-project` (`skill://toli-projects`).
5. Note the project's fixed working branch and workspace strategy: `branch` and `workspace` in
   `bin/toli project list --json` (absent or null branch means the current branch). Every brief names them, and
   jawans stay on their branch. If a same-branch clone is on a different branch (`bin/toli digest` flags the
   mismatch), do not switch it yourself: tell the user and ask how to proceed.

## 3. Choose the machine

The user has several machines and wants them all used. Each machine has its own Sardar that dispatches only its own
jawans (docs/sardars.md); you dispatch only here and hand work for another machine to its Sardar. Queues steer where
work goes, never CPU, load or memory; there is no locking between jawans.

- `bin/toli pick --project <project>` ranks machines by task-queue depth, shortest first (ties: the one with the
  clone, then this machine, then name). It prints `local` when this machine wins: run it here (step 4 onward).
- Before starting a jawan here, check this machine's jawan slots: the digest's `jawans <n>/<slots>` line (also in
  `bin/toli resources` and `bin/toli fleet queues`). Native subagents (an active task with `--agent <id>`) share
  `capacity.maxRuns` with `bin/toli spawn` runs. When it says `jawans at cap N/N ...: queue instead`, start no
  native subagent: leave the task queued (`bin/toli task add ...`), delegate it to a shorter queue, or use
  `bin/toli spawn`, which queues the run until a slot frees. A task you park for a free slot here with
  `bin/toli task wait` takes an `--on` text starting with `slot` (`--on "slot: after T610"`, `--on "slot (3/3 busy)"`)
  or `next free slot`, so it still counts in this machine's queue (exact grammar: docs/fleet.md "Waits on a free slot
  are queue"); any other wait text, or one naming another machine (`on <machine>`), is not queue.
- Another machine wins: record the task and write its brief as usual (step 4), then, instead of spawning, hand it
  to that machine's Sardar:

        bin/toli delegate <machine> "<short title>" --brief data/projects/<project>/briefs/T<n>.md \
          --project <project> --for T<n> --shape ship|scout [--tier <tier>] --note "<the user's words>"

    It adds the task to that machine's backlog, wakes its Sardar (who clones the project if needed and dispatches
    its own jawans) and prints the fleet id `<machine>/T<n>`; `--for` marks your local task as active with that id.
    Unreachable machines get it from `state/outbox/` once they answer. Tell the user in one line where it went and end
    the turn.

- Verifying on another machine (step 6, a verify-only machine for the project, or any other): delegate the filled
  verify brief with `--verify`, never by title alone:

        bin/toli delegate <machine> "Verify T<n>: <short title>" --brief data/projects/<project>/briefs/T<n>-verify.md \
          --project <project> --for T<n> --verify

    A machine verify-only for the project takes verify work; plain ship work it hands back.

- Several independent tasks (a toli): spread them by delegating to the shortest queues (`bin/toli fleet queues`,
  run async) instead of stacking them on one machine.
- `pick` exits 2 only when no machine is reachable or qualifies (each machine's reason is printed): queue it with
  `bin/toli task add ...` (leave it queued) and tell the user why.

Work also arrives from other Sardars: a `delegated T<n> from <machine>` wake is a task of ours; dispatch it like any
other (its brief is already saved, with the delegator's ids rewritten to ours: its own `--for` task is our `T<n>`,
any other of its own tasks `<machine>/T<n>`; never put the delegator's bare ids back into a brief). A brief you
delegate names another machine's task qualified (`<machine>/T<n>`): only bare ids of this machine's own tasks are
rewritten on arrival. Results and holds of tasks you delegated come back as wakes (`<machine>/T<n>
done|held|dropped: ...`): relay them, and record the user's answer to a delegated hold with `bin/toli task answer
<machine>/T<n> "<their words>"`, which goes to the owning machine.

## 4. Record and brief

    bin/toli task add <project> "<short title>" --shape ship|scout|verify --note "<the user's words>"

This prints the task id `T<n>`. Fill in `docs/brief-template.md` for the task: the user's intent verbatim, the goal
(below), project path (`bin/toli project path <project>`), the notes file, the vision (the repo-root `VISION.md`, any
case, or until it exists the project's private draft under `data/projects/<project>/`; jawans decide forks within it
and hold when a choice collides with it), the fixed branch (step 2), spec, acceptance evidence, out of scope, the
rules block unchanged, the Browser line (the user's signed-in profile from data/preferences.md through the relay, or
`Browser: none`; every brief fills it), and the Landing section (keep exactly one option).
Every brief keeps `TOLI_BRIEF v1` as its exact first line; AGENTS.md uses that line to tell jawans apart from Sardar,
so a brief without it makes the jawan act as Sardar. Save the filled brief as
`data/projects/<project>/briefs/T<n>.md` (verifier and fix briefs as `T<n>-verify.md`, `T<n>-fix<k>.md`) so a
re-dispatch or a later question can reuse it. `task add ... --brief - <<'EOF'` records the task and saves its brief in
one step, byte for byte; from a shell, only ever pass a brief through a quoted heredoc (`<<'EOF'`) or a file: an
unquoted `<<EOF` or a double-quoted argument runs the brief's backticks as commands (docs/cli.md "Tasks").

If `bin/toli project setup <project>` would flag the delivery mode or the notes as missing (digest says the project
needs setup), still dispatch the request, and offer `/setup-project <project>` in the same reply. A project with no
build check declared (`check` null in `bin/toli project list --json`; its commits and pushes warn) gets the question
in that same reply: "what command proves <project> builds?", with the command `bin/toli project setup <project>`
suggests; record the answer with `bin/toli project set <project> --check "<command>"` (docs/projects.md "Build check").

**Live-stack projects** (`liveStack: true` in `bin/toli project list --json`; docs/projects.md "Live-stack mode"):
this machine's jawans all code in the one shared checkout against its running dev stack, so give the machine several
parallel tasks at once (up to its `capacity.maxRuns`) instead of queueing them. Keep the brief's `## Live stack`
section with the start, logs and health commands from the notes' `## Live stack mode`: each jawan never runs its own
full build/test/lint while coding, commits only its own paths, fixes the compile and runtime errors its change caused
in the live logs (leaving others' to them), then tests its feature in the browser against the green stack plus its
own scoped tests. The full check runs once on the machine at integration or push, not in every brief's Validate:
write Validate as the scoped tests plus the Health command. If the stack is down, the brief's first step is its Start
command.

### The goal

Every brief's `## Goal` tells the jawan when it is done, so it loops (plan, act, validate) instead of stopping at
"looks done". Write it from the user's words and the project notes:

- **Full form** (Objective, Constraints / out of scope, Validate, Stop when, Record): every ship brief, and any scout
  that is long or multi-step (an audit across many files, a reproduction that needs the stack running).
- **Short form** (Objective, Stop when = the exact questions the report answers): scouts and quick lookups.
- Objective: one concrete outcome in one sentence, taken from the user's words; never "improve" or "look into".
- Validate: a literal command, runnable as-is. Ship work always starts with the project's declared build check,
  `bin/toli project check <project>` (`--task <T-id>` per-task), and adds the full production build (e.g.
  `docker build .`) when the task touches build files (Makefile, Dockerfile, `.dockerignore`, CI config, dependency
  manifests). Then the test or smoke command from `data/projects/<project>/notes.md`
  (or the project's AGENTS.md), narrowed to the files touched when the notes say how, plus any check the task adds
  (a curl, a CLI call). Unknown or flaky? Dispatch a scout first whose Stop when is "the report names the exact
  Validate command for this task, shows it running green on the current code, and names a machine-checkable Stop
  when"; then write the ship brief from its report.
- Stop when: machine-checkable ("Validate exits 0 with 0 skipped and the new test is among the passes"), never a
  judgement ("works well").
- Record: the brief's report format (scouts: the report path).
- Keep the template's clause against weakening checks unchanged. The verifier re-checks Stop when independently.

`bin/toli spawn` warns when a ship brief has no `## Goal`; a native-subagent dispatch gets no warning, so check it
yourself. A jawan reports `Stop when: met`, or `not met` with what blocked it; a blocked jawan that needs the user
holds its task (step 6).

Build the acceptance lines from the notes file:

- Always: the project's test or smoke command.
- UI or API work and the notes have `## URLs`: logs checked (the `## Local stack` logs) and the local URL verified
  with a headless browser (UI) or HTTP request (API). Staging URLs are for read-only checks only.
- UI changes: before/after screenshots at each width listed in the notes' `## Proof` section.
- Browser or screenshot work (UI checks, screenshots, scraping): the template's line to close every browser it
  starts before reporting. A `bin/toli spawn` run's leftover automation browsers are closed when it exits; a native
  subagent's are not.
- Bug fixes: a reproducing test, with its failing output before the fix and passing output after.
- A fix of a ticket, or a bug finder that offers tickets: keep the template's "Is the ticket free?" section. The
  jawan runs `bin/toli claim check <KEY>... --task <T-id>` per candidate key before it starts or offers one (open
  tasks about the key on every machine and every release ledger; exit 2 when taken), and reads the ticket's own
  comments for a claim toli cannot see. A shortlist names each key's claim check line. Never offer or fix a taken key.

Landing (the brief's Landing section):

- Ship, default: "verified by a second jawan". The implementer self-verifies and reports without committing.
- Ship, land yourself: only when the user waived review for this work, or the change is docs/config only.
- Scout: the jawan writes `data/projects/<project>/reports/T<n>.md` and closes the task itself.

If the stack must be running for the evidence and the notes declare `## Local stack`, tell jawans in the Spec to use
the declared commands (or start it yourself as a named background service, `skill://toli-stacks`). Then mark the task
active with the jawan's id once you have spawned it (step 5): the native subagent id (e.g. omp `agent://<id>`), or
nothing for `bin/toli spawn --task`, which records its run id itself:

    bin/toli task start T<n> --agent <id>

## 5. Spawn jawans, then end the turn

### Workspace per strategy

`same-branch` projects, and toli itself, need no preparation: every jawan edits the one checkout in place, in
parallel, and lands with `bin/toli commit <project> -m "..." -- <its paths>` (`toli` for toli itself, after
`just check`). That commit is built from the branch tip in a private index, so other jawans' half-done edits and
commits are safe. Never put a git worktree in a brief, not even a temporary one for a clean build or commit; the
brief template already says so. One code folder, one build folder: every jawan builds in its checkout's normal build
folder, so never write "own `CARGO_TARGET_DIR`", "build in a temp dir", "`git archive` copy" or "verify on a
scratch copy" into a brief; Cargo's lock handles concurrent builds. Build jobs have one cap per machine,
`capacity.cargoJobs` in config/machine.json: `bin/toli spawn` sets `CARGO_BUILD_JOBS` to it and puts toli's cargo
shim first on PATH, and the lead session gets both too, so its native subagents' heavy cargo commands queue for a
heavy-build slot the same way. A native subagent's brief for a shared Rust clone says the
same line as the brief template: never `-j` or `CARGO_BUILD_JOBS`, no extra `RUSTFLAGS`/profile/features, the
project's own commands. Briefs for toli itself say: edit in place on `develop`, `just check`, then
`bin/toli commit toli`.
Every jawan brief keeps the rule: never send signals (STOP, CONT, TERM, KILL, ...) to omp, claude, tmux, terminals,
the lead, or any process you did not start yourself; to pause, stop starting new steps. Native subagents run inside
the lead's own process, so a signal to it freezes Sardar and every other jawan.

Ship work on a `branch-per-task` or `worktree-per-task` project (opt-in strategies the user chose for that project)
runs on the task's own branch, prepared before the
jawan starts. `bin/toli spawn --task T<n>` does it itself (switches the clone to `toli/T<n>-<slug>`, or adds the
worktree `projects/.worktrees/<project>/T<n>`), runs the jawan there, and appends the path and branch to the brief.
For a native subagent, run `bin/toli workspace prepare T<n>` first (fast bookkeeping) and put the path and branch
it prints into the brief's Project section. Branch-per-task refuses while another live task holds the clone on a
different branch: tell the user, and either wait for that task or offer `same-branch` for the project. The
verifier reuses the same workspace (`spawn --task T<n> --work verify`, or the path from `bin/toli task list --json`).
Scouts read the plain clone. Finished worktrees are cleaned with `bin/toli workspace prune` (a jawan runs it);
it keeps live ones and any holding unlanded work (dirty files, or commits on neither the base nor origin), with no
flag to override.

### Where the jawan runs

Two ways to start a background jawan, both non-blocking:

- **Native async subagents** of the harness you (the lead) run in: omp's `task` tool, Claude Code's Agent/Task tool
  (background by default), Grok's `spawn_subagent` with `run_in_background`. Default when you run in one of these.
  **Pick the model by picking the agent** (omp's `task` takes no model; toli writes one agent per kind of work with
  this machine's model list, `bin/toli harness sync`): see "Which agent" below. On Claude Code pass the kind's model
  (`bin/toli models show --harness claude`) as the Agent tool's `model`. `bin/toli models show` lists each kind's
  models here; `bin/toli spawn --dry-run --work <kind>` prints the model and agent (docs/harnesses.md "Model tiers").
- **`bin/toli spawn`**: the universal path. Required when your harness's subagents block or do not exist (Codex,
  Cursor CLI, pi), when the work should run on another harness or model, or when it must outlive this session:

        bin/toli spawn --task T<n> --brief data/projects/<project>/briefs/T<n>.md [--harness omp|claude|codex|cursor|grok|pi] [--model <m>] [--tier light|standard|deep] [--work scout|qa|desk|mechanical|ship|verify|release]

    It returns a run id at once; without `--harness` it uses `harness` in `config/machine.json` (default omp, per-work
    overrides), and the model of the work's kind (`--work`, else the brief's `Work:` line, else the task's shape;
    `--tier` or a `Tier:` line overrides). Its outcome arrives as a
    `[toli wake]` message like any inbox item. `bin/toli runs` lists runs with their model;
    `bin/toli run status|log|kill <id>`; never poll them while the user may talk. A missing CLI fails at once with its
    install command: tell the user, or pick another harness. Details: `docs/harnesses.md`.

### Which agent (omp `task` tool): the kind of work picks the model

Every brief names its kind of work in its header (`Work: <kind>`, docs/brief-template.md). Pass the matching agent;
never leave it out, or the subagent runs on your own (most expensive) model:

| Work                                                                               | agent             | effort |
| ---------------------------------------------------------------------------------- | ----------------- | ------ |
| testing: QA slices, test campaigns, reproductions, UI/CLI/API checks (`Work: qa`)  | `toli-qa`         | med    |
| QA desk: triaging tester findings, dedupe, filing and updating bugs (`Work: desk`) | `toli-desk`       | med    |
| investigations, code maps, audits (scout shape, `Work: scout`)                     | `toli-scout`      | lo/med |
| mechanical edits, renames, bookkeeping, data collection (`Work: mechanical`)       | `toli-mechanical` | lo     |
| code changes, implementation, hard bugs (ship shape, `Work: ship`)                 | `toli-ship`       | med/hi |
| verify ship work and land it (step 6, `Work: verify`)                              | `toli-verify`     | med    |
| release steps (`Work: release`)                                                    | `toli-release`    | med    |

Testing is the bulk of the usage: always `toli-qa` (or `--work qa` on spawn), never the default agent. A brief with a
`Tier:` line runs on that tier's model: use `bin/toli spawn` for it (agents carry the kind's model, not the tier's).
The `toli-*` agents have write, bash and subagent access, like `task`; never use the read-only `scout` agent or omp's
`reviewer` for toli work (no write/edit tools). A verifier may spawn `qa-tester` or browser helpers itself for
UI/CLI/API checks. On `bin/toli spawn` every jawan is a full session. The user changes which model a kind runs on with
`bin/toli models set <kind> <model>[,<fallback>...] [--fleet]` (docs/harnesses.md); never edit the agent files.

- A toli of jawans for work in different projects goes out in a single `task` call (or one `spawn` per task).
- Several jawans on the same project in parallel are allowed, even in the same files. Give each its own task id.
- The brief is the whole context; jawans cannot see this conversation.

**The async rule.** Every spawn is a background job: the call returns at once. Then reply to the user in one or two
lines ("Ji <user>, T12 is with a jawan; I'll tell you when it lands.") and end the turn. Never call `wait`, and never
poll `proc://` or `agent://` while the user may talk. Results arrive by themselves as new turns. If the user changes
their mind about a running jawan, steer it with `write agent://<id>`; do not kill and re-spawn it.
`bin/toli spawn --task T<n>` refuses while T<n> has a live run and names it; `--replace` stops that run (as `run kill`
does) and starts the new one, only when the running jawan cannot be steered (wrong harness, model or brief beyond
repair).

## 6. Independent verification (ship work)

When an implementing jawan's result arrives on a "verified by a second jawan" task, do not read or judge its
evidence yourself. Fill in `docs/verify-brief-template.md` with the original brief and the implementer's full report
(or its `agent://<id>`), and spawn a fresh `task` jawan (effort med) with it, or `bin/toli spawn --work verify`.
Not omp's `reviewer`: it has no write or edit tools and its prompt forbids builds, so it cannot re-run the checks,
write its report, or commit. Then end the turn again.

The verifier re-runs the checks against every acceptance line and either lands the work (`bin/toli commit` +
`bin/toli task done`) and returns `PASS <sha>`, or returns `GAPS` without committing.

- `GAPS`: spawn a fix jawan with the original brief plus the gaps verbatim in its Spec, then verify again. After two
  rounds of gaps, decide, then tell (below), or hold the task in the Needs-you format (`bin/toli task hold T<n>`
  with `--question "..."`, 2-4 `--option "<choice> => <what happens then>"`, `--recommend <n> --blocks "..."`, and
  `--reversible` when the recommended option is safe to undo) and raise it with the queue.
- `HELD` or an implementer that reports an open question: the jawan already recorded the hold. Check `bin/toli
needs`; if the hold lacks options or a recommendation the answer needs, re-hold it with them from the report. Raise
  it by pasting `bin/toli needs --table` output; never list holds as bare ids (batched with any other open
  questions, never one by one across turns; a relay that adds none says "N questions waiting (`needs --table`)").
  Record the reply verbatim with `bin/toli task answer Q<n> "<answer>"` (or `T<n>`), and dispatch the unblocked task
  in the same turn (`skill://toli-ahoy`).
- Decide, then tell (you and every jawan): when the recommended option follows the user's earlier words (brief, notes,
  decisions) and is reversible, take it without holding and report it as `decided: <X>, reversible by <Y>`. Hold
  only for new scope or behaviour that contradicts their words, destructive or irreversible steps, security-sensitive
  changes, money, and push to main, MRs/PRs, merges, tags or releases. A reversible hold is marked `--reversible`
  (toli refuses the mark on those kinds); it waits for them like any other unless the installation applies the
  recommendation after a timeout.
- A jawan that died without a result (session ended, crash): check `bin/toli task list --json`; re-dispatch the task
  with the same brief.

## 7. Delivery beyond a commit

Default delivery for `same-branch` projects (the user's standing choice) is the commit the verifier (or the
land-yourself implementer) made on the working branch, never pushed. `bin/toli commit` refuses when the clone is not
on the project's fixed branch; never switch branches to get past it, ask the user. Per-task projects land through a
pushed task branch and PR/MR. Pushing, PRs, standing grants, other delivery modes (pr, no-mistakes), and branching
are in `skill://toli-deliver`; releases are in `skill://toli-release`, only on the user's word.

## 8. Report to the user

When the verdict arrives: outcome first, in plain words: what changed, which project, commit sha, what evidence
passed (from the verifier's report). No internal jargon (brief, tick, digest). Full URLs if any PR exists.
