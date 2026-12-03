# How toli works

toli is a folder you open your coding agent in. The agent session started there is the **lead** (Sardar by
default). You talk only to the lead; the lead turns every request into a written task and hands it to **jawans**,
background subagents that do all of the work: reading code, investigating, testing, committing, writing reports.
A group of jawans sent out for one request is a toli; all jawans across your machines are the paltan (all names:
[README](../README.md#the-names)).

## The one principle

**The lead never works; jawans do everything; the lead stays available.** The lead does not read code, check proof,
commit, write reports, build pages, or run releases, not even "quick" ones. Its own job is only:

- listening to you, picking the project, and asking at most one clarifying question;
- writing the brief for a jawan ([brief-template.md](brief-template.md),
  [verify-brief-template.md](verify-brief-template.md));
- fast bookkeeping with `bin/toli` (tasks, digest, project settings);
- asking you before anything that pushes, merges, releases, or destroys.

On omp and Claude Code a guard enforces this: the lead may write only toli's own records (`data/`, `state/`,
`config/`) and may not read project code. Jawans are never guarded. Details: [harnesses.md](harnesses.md#lead-guard-and-guidance).

## A request, start to finish

```mermaid
sequenceDiagram
    participant You
    participant Lead
    participant Jawan
    participant Verifier
    You->>Lead: "fix the login bug in billing-api"
    Lead->>Lead: task add, write brief
    Lead-->>Jawan: dispatch in the background
    Lead->>You: "On it (T12)." - free again
    Jawan->>Jawan: change, test, collect proof
    Jawan-->>Lead: result arrives by itself
    Lead-->>Verifier: second jawan checks the proof
    Verifier->>Verifier: re-run checks, commit, close T12
    Verifier-->>Lead: verified + commit sha
    Lead->>You: outcome in plain words
```

1. **Record.** Every request that implies work becomes a task in the same turn (`bin/toli task add`), so nothing
   is lost even if it is only an aside. Each task has a shape: **ship** (changes code) or **scout** (investigates
   and writes a report to `data/projects/<project>/reports/`, never touches code).
2. **Dispatch.** The lead fills in the brief (your words verbatim, a goal with a Validate command and a
   machine-checkable Stop when, spec, acceptance lines, the project's notes) and starts a jawan in the background:
   the harness's own async subagents, or `bin/toli spawn` on any installed harness. The jawan works until the goal
   holds or it is blocked. The lead replies in a line or two and ends its turn; you can keep talking or ask for more
   work.
3. **Work in parallel.** Several jawans (a toli) can run at once, even on the same project and the same files.
   Nothing is locked or queued; each jawan commits only the paths it changed. Where they work depends on the
   project's [workspace strategy](projects.md#workspace-strategy).
4. **Result.** When a jawan finishes, its result arrives in the chat on its own (see [Results find you](#results-find-you)).
5. **Verify.** For ship work a second, independent jawan checks the first one's evidence against the acceptance
   lines, re-runs the checks, then commits with `bin/toli commit` and closes the task, or reports what is missing
   and the lead sends a fix.
6. **Report.** The lead tells you the outcome in plain words, with full links to any commit, PR, or report.

Questions a jawan cannot answer put the task on hold (`bin/toli task hold`) with 2-4 options (a hold without them
is refused, so every question can be answered by number), a recommendation, and
what it blocks. Held tasks are the Needs-you queue (`bin/toli needs`, the top of the digest): the lead raises them
together at session start, after results that add questions, or when you ask (`/ahoy`), never one at a time or every
turn, always as the table `bin/toli needs --table` prints (five rows a batch under "N questions waiting, batch k of
m": Q#, the task, the question, project, what it blocks and its age, and the lead's pick; "next batch" for more), never
as a list of bare ids. Each question keeps its Q number until it is answered, and a number is never reused for
another question. You reply by number ("Q1: yes, Q3: 2"); `bin/toli task answer Q<n>` records your reply verbatim in
the project's `decisions.md` and names every task waiting on it, and the lead dispatches all of them right away. An
active task whose jawan stopped with nobody re-dispatching it, or a machine left idle with queued work, is raised to
the lead within minutes, away mode included
([fleet.md](fleet.md#oversight)). So is work that would otherwise lie buried: an answer no run took up (`resume
now`), a delegation whose owner machine died or was removed (`re-home`), a parent whose delegated children all closed
(`child closed`), a wait on another machine from which nothing comes back by itself (`stale wait`), and orphans past
the digest's stale lines whose last run ended with no update since. A task for
later is deferred (`bin/toli task defer T<n> --until <date>`), not left active: it returns to the Needs-you queue on
that date.

## Proof before done

Work is done only when jawans pasted real output for every acceptance line, and for ship work a second jawan has
checked it. The brief always asks for the project's tests or smoke check. When the project's notes say so:

- UI and API work: the logs are checked and the local URL is opened in a headless browser or requested over HTTP;
- UI changes: before/after screenshots at the widths in the notes' `## Proof` section;
- bug fixes: the test failing before the fix and passing after.

Staging is only read, never changed, and jawans stop at any OTP or captcha.

## Safe by default

- Work lands as a commit on the project's branch, as its [delivery mode](delivery.md) says. Nothing is pushed,
  merged, released, or opened as a PR without your word for that specific change, unless you gave the project an
  explicit standing grant.
- Uncommitted work is never discarded: no `git reset --hard`, `git checkout -- <path>`, `git stash`, `git clean`,
  branch deletion, or force push over changes the jawan did not make.
- Destructive, irreversible, or security-sensitive actions always go to you first.
- No git worktrees or terminal multiplexer windows, except the per-task worktrees toli itself creates for a
  project whose strategy is `worktree-per-task`.
- One code folder, one build folder: jawans build in the checkout they work in, into its normal build folder,
  never a private build directory or a temporary copy of the code; concurrent builds wait on the build tool's lock.
  Heavy builds take turns in the machine's heavy-build slots (`capacity.buildSlots`, default one per six cores)
  instead of all compiling at once, and each uses one slot's share of the cores, `capacity.cargoJobs` in
  config/machine.json (mirrored in ~/.cargo/config.toml `[build] jobs`); see
  [fleet.md](fleet.md#heavy-build-slots).
- No AI co-author trailers (`bin/toli commit` strips them); your name appears in chat only, never in commits,
  PRs, or code.
- Scheduled and headless runs never push, merge, open PRs, or ask questions; they write results to files.
- A finding or recommendation is evidence, not permission to change code.

## Results find you

Jawan outcomes, scheduled job results, and messages from other machines' leads (delegated tasks, their results and
questions, `bin/toli talk` words) land in toli's records (`data/inbox/`, `data/jobs/`). `bin/toli wake` takes
everything new since the last call, once, and the harness brings it into the chat:

- **omp**: the extension (`.omp/extensions/toli.ts`) runs `wake` every minute and pushes a `[toli wake]` message
  into the session, so the lead relays it without being asked. A busy lead gets it as an aside, which cuts short a
  `wait` on its own jobs or subagents, so a `bin/toli talk` message is read within the minute, not when the wait ends.
- **Claude Code**: the prompt hook runs `wake` and adds new results to your next message.
- **Codex, Cursor, Grok, pi**: the lead sees them in `bin/toli digest`.
- **No session open**: the machine's lead service (`bin/toli lead install`) takes them in a headless turn of the same
  lead conversation ([sardars.md](sardars.md)).

Delivered items keep showing in `bin/toli digest` and `/bearings` until acknowledged with the ack commands the wake
or the digest's Next block prints (`bin/toli inbox ack --through <stamp>`, `bin/toli job ack --through <stamp>`): an
ack covers only the items that were shown, so one arriving meanwhile wakes the lead again ([jobs.md](jobs.md)).
Long-running things (fleet probes, lavish pages) also run in the background and arrive the same way. Every machine
has its own lead: work for another machine is delegated to its lead, which dispatches its own jawans and sends the
result back here ([sardars.md](sardars.md)).

## Talking to the lead

Say what you want in plain words. A few modes and pages help:

- **Coming back**: after 30 minutes or more without a message from you, the lead's next reply starts with what needs
  you, what finished (with links), and what is still running. `/bearings` gives the full picture any time.
- **`/quiet`**: you are here but want only outcomes, failures, and decisions.
- **`/afk`**: you are away; the lead keeps working the queue and gives one summary when you are back.
- **Decision pages**: when you prefer pages, there are several options to weigh, or a large report, a jawan builds a
  lavish page (`npx -y lavish-axi`) so you can tick choices in the
  browser instead of typing. Pages live in `.lavish/` and are never shared. Yes/no questions stay in chat.
- **Local stacks**: if a project's notes have a `## Local stack` section, the lead starts and stops the stack in the
  background with exactly those commands. Migrations, logs, and health checks go to a jawan.

Every slash command is listed in [cli.md](cli.md#slash-commands).

## Records

Everything toli knows lives in plain files inside the toli folder. Tracked files (the contract `AGENTS.md`, skills
and commands in `.omp/`, `bin/`, `src/`, `docs/`) are the same on every machine; everything below is gitignored and
private to each machine.

    projects/<name>/             project clones (or symlinks to your own checkouts)
    projects/.worktrees/         per-task worktrees (worktree-per-task projects)
    config/machine.json          this machine: name, role, capacity, harness, defaults, memory budget, retention
    config/fleet.json            every machine (docs/fleet.md)
    config/jobs.json             scheduled jobs (docs/jobs.md)
    config/persona.json          optional names (docs/setup.md)
    local/                       private machine helpers (docs/helpers.md)
    data/projects.json           this machine's projects
    data/backlog.json            tasks: queued, active, held, done, dropped
    data/projects/<p>/           notes.md, briefs/, reports/, runs/, decisions.md (docs/projects.md)
    data/preferences.md          your preferences (docs/memory.md)
    data/learnings.md            lessons learned across projects
    data/reports/                toli-wide reports
    data/jobs/<name>/<stamp>.md  job results, named by run start; <stamp>-skipped.md: ticks skipped mid-run
    data/inbox/, data/remote/    messages from jawans and other machines; old remote run outputs without a project
    data/archive/                archived memory entries and old tasks; never loaded
    state/                       session, job and ack state, outbox/, runs/, jawan run records, lead/
    logs/, .env*, .lavish/

`bin/toli digest` reads all of it at the start of every session: this machine's name and role, the Needs-you queue
first, each project's branch and uncommitted state, work in flight, unseen job results, and inbox messages.

## Where to go next

- Tasks, projects, and where jawans work: [projects.md](projects.md)
- How work lands: [delivery.md](delivery.md)
- Several machines: [fleet.md](fleet.md), [sardars.md](sardars.md)
- Timed jobs: [jobs.md](jobs.md)
- Memory and cleanup: [memory.md](memory.md)
- Harness details and `bin/toli spawn`: [harnesses.md](harnesses.md)
