# Command reference

Two kinds of commands: **slash commands** you type in the lead's chat, and the **`bin/toli` CLI** the lead and
jawans use for bookkeeping. You rarely need the CLI yourself; saying what you want in plain words is enough.

## Slash commands

| Command                                      | What it does                                                                            |
| -------------------------------------------- | --------------------------------------------------------------------------------------- |
| `/setup`                                     | Finish first-run setup ("set up toli" works too) ([setup.md](setup.md))                 |
| `/bearings [lavish]`                         | Status overview: work in flight, questions waiting, job results, inbox                  |
| `/ahoy`                                      | Go through every task waiting on a decision                                             |
| `/add-project`, `/drop-project`              | Register (clone or link) or remove a project ([projects.md](projects.md))               |
| `/setup-project <name>\|--all`               | Review a project's setup and fill what is missing                                       |
| `/schedule add\|list\|pause\|resume\|remove` | Recurring jobs in plain words ([jobs.md](jobs.md))                                      |
| `/stow`                                      | Save what was learned; re-check stale memory; tidy the backlog ([memory.md](memory.md)) |
| `/afk [off]`                                 | You are away: keep working the queue, one report on return                              |
| `/quiet [off]`                               | You are here: only outcomes, failures, and decisions                                    |
| `/sync-toli [--all]`                         | Update toli on this machine, or every machine ([fleet.md](fleet.md))                    |
| `/fleet-health`                              | Every machine's CPUs, CPU used, RAM, swap and disk, with totals ([fleet.md](fleet.md))  |
| `/fleet-work`                                | What every machine's lead and jawans are doing; open tasks, unpushed commits            |
| `/fleet-push`                                | Every machine's clones: unpushed commits, push ages, dirty files, blocked pushes        |
| `/fleet-questions`                           | Every open question across the fleet as one numbered list                               |

They exist in every harness that supports project commands; `bin/toli harness sync` links them
([harnesses.md](harnesses.md)).

## `bin/toli`

`bin/toli --help` prints the synopsis; every line of it is below, grouped by topic. `--help` or `-h` anywhere before a
bare `--` on any command or subcommand (`bin/toli task add --help`) prints just that command's lines and exits 0,
without running it. Most commands take `--json` for machine-readable output. Exit code 0 is success, 1 a failure with
the reason on stderr, 2 an unknown command or, for `pick`, no machine reachable or qualifying.

### Setup and status

    init --name <machine> --role coordinator|worker [--coordinator-ssh <host> --coordinator-root <path>] [--inbound on|off] [--attended on|off]
    setup status [--json] | notice [--json] | snooze | seed-local
    doctor [--json]
    digest [--json] [--fleet]
    version [--json]
    upgrade [vX.Y.Z|--latest] [--check]
    update check [--due] [--json] | status [--json] | snooze <vX.Y.Z> | off | on

- `init`: write this machine's `config/machine.json` and seed `local/`; re-running keeps the other settings.
  `--attended off` marks a worker nobody sits at: its questions go to the coordinator
  ([sardars.md](sardars.md#machines-nobody-sits-at)).
- `setup`: the first-run checklist, the told-once notice, snoozing it, and seeding `local/` ([setup.md](setup.md)).
- `doctor`: check tools, harnesses, forge auth, config, clones (and the git hooks each declares but has not
  installed), fleet, scheduler, the tick's age and the lead service's exit status ([jobs.md](jobs.md),
  [sardars.md](sardars.md)), scheduled jobs' health ([jobs.md](jobs.md#job-health)), and memory budget.
- `digest`: the session-start summary, its `job health` block included; `--fleet` adds every machine.
- `version`, `upgrade`: the installed release and moving to another one ([install.md](install.md)).
- `update`: the daily check for a new release, snoozing a version, switching the check off
  ([install.md](install.md#update-check)).

### Projects

    project add <name> <git-url> [--mode commit|pr|no-mistakes]
    project ensure <name> <git-url> [--mode commit|pr|no-mistakes]
    project link <name> <path> [--mode commit|pr|no-mistakes]
    project list [--json] | path <name> | check <name> [--task T<n>] [--json]
    project set <name> [--mode <m>] [--branch <b>|none] [--base-branch <b>|none] [--task-branch <pattern>|none] [--release-branches <glob>[,<glob>...]|none]
                [--forge github|gitlab|bitbucket|none] [--forge-host <h>|none] [--workspace same-branch|branch-per-task|worktree-per-task] [--standing-push yes|no]
                [--standing-pr yes|no] [--live-stack yes|no] [--role full|verify-only] [--release-priority yes|no] [--slot-at-heavy-step yes|no]
                [--hook-timeout <seconds>|none|default] [--build-memory <MB>|none] [--check <command>|none] [--catch-up yes|no|default] [--catch-up-checks <command>|none]
                [--catch-up-push yes|no] [--catch-up-trailer '<Key>: <text>'|none] [--pause-during-builds <names>|none] [--stop-during-builds <names>|none]
                [--integration-branch <b>|none] [--rail <machine>|none] [--pr-only yes|no] [--keep]
    project set --all --workspace <strategy> [--keep]
    project drop <name> [--delete-clone] [--delete-data] | import [--dir projects]
    project setup <name> [--json] | setup --all [--json]

- `add` clones into `projects/<name>`; `link` registers an existing checkout through a symlink; `ensure` is the
  idempotent form a delegated task's jawan runs on a machine without the clone; `import` registers clones already in
  `projects/`. `add` and `ensure` also install the git hooks the repo declares where toli can tell how, and print the
  command for the rest ([projects.md](projects.md#git-hooks)).
- `set` records delivery, branch, forge, workspace strategy, and standing grants ([delivery.md](delivery.md),
  [projects.md](projects.md#workspace-strategy)). `--branch <b>` also switches a clean clone to `<b>`, or prints the
  `git -C <clone> switch <b>` command when it cannot ([delivery.md](delivery.md#delivery-modes)).
  `--release-branches "<glob>,..."` declares the release branches `commit` accepts besides the working branch
  ([projects.md](projects.md#committing-on-another-branch)). `--live-stack yes`
  puts the project in live-stack mode ([projects.md](projects.md#live-stack-mode)). `--release-priority yes` makes
  other projects' heavy builds on this machine wait while the project's `--work release` run runs
  ([fleet.md](fleet.md#release-priority)). `--slot-at-heavy-step yes` says the project's gate recipes and pre-push
  hook run their heavy steps through `bin/toli build-slot --`: they run without a heavy-build slot until their first
  heavy step and hold one from there to their end ([fleet.md](fleet.md#heavy-build-slots)).
  `--hook-timeout <seconds>|none|default` sets how long each of the
  project's commit hooks may run under `bin/toli commit` (`none`: no limit; `default`: back to the machine's
  `capacity.commitHookTimeoutSeconds`, 300 s when unset; [projects.md](projects.md#git-hooks)). `--build-memory <MB>`
  declares the memory one heavy build of the project needs, for a project whose single compile unit outgrows a
  machine's `capacity.buildMemoryMax`: its builds' slots get it instead of the cap, a machine that cannot give it
  refuses them up front, and `pick`/`delegate` pass such machines over (`none` clears it;
  [projects.md](projects.md#build-memory)). `--check "<command>"`
  declares the project's build check, the command that proves it builds (`none` clears it;
  [projects.md](projects.md#build-check)). `--catch-up no` stops
  the release catch-up for the project on this machine (`default`: on again), and `--catch-up-checks "<command>"` names
  the quick checks its jawan runs after each merge (`none`: the ones the project's notes name); `--catch-up-push no`
  keeps every catch-up merge local on this machine, for a box that cannot run the project's push gate, and
  `--catch-up-trailer '<Key>: <text>'` ends each catch-up merge message with that trailer line (`{tag}`, `{base}`,
  `{branch}` filled in) for a project whose commit-msg hook demands one (`none`: no trailer)
  ([projects.md](projects.md#release-catch-up)). `--pause-during-builds <names>` and `--stop-during-builds <names>`
  name the dev-stack containers every heavy build pauses or stops (comma-separated; `none` clears;
  [fleet.md](fleet.md#dev-stacks-and-heavy-builds)). `--integration-branch <b>` names the branch the project's work must
  reach, `--rail <machine>` the machine that lands it there and `--pr-only yes` a project that lands by PR only, never
  a merge: the landing guard in `fleet check` chases work not in it ([fleet.md](fleet.md#landing-guard)). Switching a per-task
  project to `same-branch` while a live task still works in its per-task workspace records a toggle:
  `workspace prepare` refuses new tasks until it switches back, or `--keep` keeps the switch for them too
  ([projects.md](projects.md#workspace-strategy)).
- `drop` keeps the clone and data unless asked; it refuses a dirty clone or unpushed commits.
- `check` runs the project's declared build check on the checkout's files as they are, uncommitted changes included,
  once per tree of those files (a pass is reused, a failed run never is), exits 0 only when it passed, and is what
  `bin/toli commit` lands on ([projects.md](projects.md#build-check)).
- `setup` is the per-project checklist ([projects.md](projects.md#setting-up-an-existing-project)); for one named
  project it first installs the repo's declared git hooks like `ensure` does.

### Tasks

    task add <project> "<title>" [--shape ship|scout|verify] [--tier light|standard|deep] [--note "..."] [--brief <file>|- (saved as its brief)]
    task list [--json] [--status queued|active|held|done|dropped] [--project <p>] [--fleet [--cached]] | show <id> [--json]
    task start <id> [--agent <id>] [--reopen] | done <id> [--report <path>] [--commit <sha>] [--note "..."]
    task wait <id> --on "<what it waits on>"   (a held task stays held; "slot ..." when only a free slot here: it is queue)
    task pin <id> [--reason "..."] | unpin <id> | defer <id> --until <date|30m|2h> [--reason "..."]
    task alive <id> [--json]   (exit 0 while a live jawan works on it, 1 when none does: for loops that hold work for it)
    task hold <id> --question "..." --option "<choice> => <what happens then>" (2-4 times) [--recommend <n|choice>] [--blocks "..."] [--reversible] [--owner-only]
    task answer <id|machine/T<n>|Q<n>> "<answer>" [--from <machine>] | drop <id> [--reason "..."] [--note "..."] | note <id> "<note>"
    task link <id> <machine>/T<n> | escalate <machine>/T<n> | handback <id> --reason "..." [--full] | rehome <machine>/T<n> [--reason "..."]
    delegate <machine> "<title>" --brief <file>|- [--project <p>] [--note "..."] [--for T<n>] [--shape ship|scout] [--verify] [--tier <t>] [--force] [--rail-ok]
    delegation receive|update|link [--from <machine>] (JSON on stdin)
    talk <machine> [--run <id>] [--for-user] ["<words>"] | talk --all "<words>"
    share "<learning>" [--to <machine>]... [--all] [--project <p>] [--source "..."] [--from-user] | share --list [--json]
    share answer <id> adopt|adapt|decline [--into learnings|preferences|notes] [--text "..."] [--note "..."]
    share receive (JSON on stdin)
    lead install|uninstall | status [--json] | run [--once] | attach | full [--status] [--json] | full --reason "..." [--until 30m|2h|<time>] [--by <who>] | full --stop [--reason "..."] [--by <who>] | full --clear | decline [<project> [--clear]] [--json] | rail [on|off] [--project <p>]... [--json]
    needs [--json] | needs --table [--batch <n>] [--size <n>] [--renumber]
    issue "<title>" (--body <text> | --body-file <file>) [--dry-run]

Every request becomes a task (`data/backlog.json`). `start` records which jawan carries it; it refuses a done or
dropped task unless `--reopen` is given, which makes it active again for a follow-up on its landed work (its worktree
and branch included) and notes who reopened it, so the follow-up is tracked on the same task; `hold` parks it on a
question for you, with 2-4 options (each with what happens next), a recommendation, and what it blocks; `answer`
records your reply verbatim in the project's `decisions.md`, prints `unblocked: dispatch T<n>`, and names every task
waiting on it (those its hold's `--blocks` names, holds whose question names it, and the project's active tasks no
live run works on), each with its brief, and posts the same as one inbox item, so the lead re-dispatches them all in
the same turn ([how-it-works.md](how-it-works.md#a-request-start-to-finish)). An active task whose recorded run
ended `oversight.staleTaskMinutes` ago (default 15) heads the digest's Next block with the run's last report line
and any answer recorded since; the tick posts it to the inbox once ([fleet.md](fleet.md#oversight)). `needs` is the
Needs-you queue: every held task, grouped by project, blocking and oldest first, with a one-line reply hint each; the
digest opens with the same list, flags holds with no question, and re-surfaces a hold unanswered for
`needs.staleDays` days (`config/machine.json`, default 7) once. `needs --table` prints one batch of the queue
(`--batch`, default 1; `--size` rows, default 5) as the markdown table the lead pastes to you, under a line with the
total ("7 questions waiting, batch 1 of 2"): `Q#` | `Ask` (task id, with the other machine's fleet id for an escalated
hold) | `Question` (its first sentence and numbered options) | `Project` | `Context` (what it blocks, and its age) |
`My pick` (the recommendation, or `none`), then a reply line. Each open question keeps one stable number while it
waits (`state/needs-numbers.json`): new holds take the next number from a counter that only grows, numbers of answered
or closed questions retire and are never given to another question, and rows print in number order. `task answer
Q<n> "<answer>"` answers the task holding that number; a retired number is refused, naming its task (and its new
number when the task asks again), and an unknown one is refused too. `needs --table --renumber` deliberately numbers
the open questions from Q1 again, in queue order. `hold --reversible` marks a hold whose
recommended option is safe to undo, so an installation may apply it when the hold stays unanswered past its own
timeout (recorded with `task answer`); it needs `--recommend` and is refused when the hold mentions push, merge, main,
MR/PR, tag, release, a destructive step, security or money. `hold` on a done or dropped task reopens it as held, with
a note on the task saying it was reopened and by whom (its jawan, the lead, or a command outside any jawan run), so a
question from a job still running after its task closed lands in `needs` instead of being lost; a jawan still holds
only its own task. `done` and `drop` cancel the task's queued `spawn` runs, naming each, so they never start; a run
already started is left to finish ([harnesses.md](harnesses.md)). `defer --until <date>` takes a task off the active
list until that date (an ISO date or time, or `30m`/`2h`): it is held with a "take it up now?" question that stays out
of `needs`, the digest and a worker's raised holds until the date, then joins the Needs-you queue aged from it;
answering or re-holding it ends the deferral. Work nobody moves heads the digest's Next block, one line each, as the
hourly `fleet check` lists it ([fleet.md](fleet.md#oversight)): `resume now:` (an answered task no run took up since,
or a hold whose answer is recorded), `re-home:` (a delegation whose owner was removed or is unheard for 2 hours;
`rehome <machine>/T<n>` takes the work back and queues its task again), `child closed:` (an active `--for` task
whose delegations all closed: close or continue it), and `stale wait:` (a `task wait --on` naming another machine
with no delegation of the task open there: its delegations there closed, or none was recorded and it sat 12 hours;
[sardars.md](sardars.md#delegation)). After the Next block's five stale lines, `N more orphans (T<a>,
...)` counts the other actives whose last run ended with no task update since; a task shown as stale is never listed
as an orphan too.

`task add --brief`, `delegate --brief` and `spawn --brief` take a brief file, or `-` to read it from stdin; either way
toli takes the text byte for byte and never passes it through a shell. Hand a brief over from the shell with a quoted
heredoc, so its backticks, `$(...)` and `$VARS` stay text:

    bin/toli task add app "<title>" --brief - <<'EOF'
    TOLI_BRIEF v1
    ...
    EOF

An unquoted `<<EOF`, or the brief pasted into a double-quoted argument, runs every backtick in it as a command before
toli sees it. `task add --brief` saves the brief as `data/projects/<project>/briefs/T<n>.md` (the file re-dispatches
and stale-task hints name); a brief whose first line is not `TOLI_BRIEF v1`, or an empty stdin, adds no task.

Task ids are unique across the fleet as `<machine>/T<n>`; a bare `T<n>` is this machine's. `task list --fleet` shows
every machine's open tasks (refreshed over ssh, `--cached` reads the last copies). `task answer <machine>/T<n>` is
forwarded to the owning machine. `delegate` hands a task to another machine's lead (it lands in that machine's
backlog, and every change to it is written back onto the `--for` task here: notes, done with commit and report,
dropped; a question wakes this lead, who answers it or `task escalate`s it to the Needs-you queue); `task link`
attaches a delegation made without `--for`; `delegation receive|update|link` is what runs on the other side. `talk`
attaches to a machine's lead conversation, or sends it words: for its lead to answer or do (`- kind: sardar`), or with
`--for-user` a question for that machine's user, which it holds in its Needs-you queue (`- kind: user-question`,
[sardars.md](sardars.md#questions-for-the-user)). `share` sends a learning to other leads, who adopt,
adapt or decline it (the answer comes back; `share --list` shows them). `lead` manages this machine's lead service,
which serves wakes in headless turns when no lead session is open ([sardars.md](sardars.md)); with `lead.dispatch:
"subagents"` (`config/machine.json`, default `"spawn"`) those turns start no jawan and leave that work unread for
the interactive Sardar's subagents. `lead rail on [--project <p>]...` marks this machine a release rail (for every
project, or the named ones; `off` ends it): `pick` and the other leads' balancing offers give it no builds or
verifies of them, and `delegate` to it warns, naming the next machine by queue, unless `--rail-ok`
([fleet.md](fleet.md#release-rails)).

`issue` reports a toli bug as a GitHub issue on toli's repository through `gh` and prints its URL, after redacting
secrets, URLs, emails, paths, addresses, hosts and the names toli knows on the machine (`--dry-run` prints the redacted
text and files nothing). Without a working `gh` it files a local task under the built-in `toli` project instead, and
says so; a title or body with nothing useful left after redaction is refused ([reporting-bugs.md](reporting-bugs.md)).
`toli` is a project on every machine without `project add`: `task add toli`, `job add --project toli`,
`spawn --project toli` and `project path toli` work, and its jawans work in the toli checkout itself.

### Landing work

    commit <project> [--task T<n>] [--branch <b> [--from <base>]] -m "<message>"... [--merge <ref> [--resolved]] [--patch <file>]... [--allow-revert <sha>]... [--patch-out <file> [--onto <ref> [--fetch]]] [-- <path>...]
      (--resolved -- [<conflicted paths>] [<merged paths you fix>]: fixes land in the merge, as Merge-amended: trailers; a clean merge too)
    branch <project> <branch>
    catch-up scan [<project>] [--no-fetch] | merge <project> --tag <vX.Y.Z> [--task T<n>] [--json] | undo <project> --branch <b> --merge <sha>
    workspace prepare T<n> [--reset | --same-branch | --rebase-to <branch> --new-branch [--drop-commits] | --adopt-branch <branch>] [--json] | list [--project <p>] [--json] | prune [--project <p>] [--dry-run] [--json]
    forge <project> [--json]
    push <project> [--task T<n> [--head <branch>]] [--branch <b> | --sha <commit> --to <branch>] [--tag <name> | --gate "<recipe>" [--gate-wait <minutes>]] [--by <machine>] [--for T<n>] [--word "<owner's word>"] [--no-hooks-ok] [--release-train]
    gate run <project> [--task T<n>] --recipe "<shell command>" [--stall <minutes>] [--json]
    gate check <project> [--task T<n>] [--sha <commit>] --recipe "<shell command>" [--json] | status <project> [--json] | stop <sha|id>
    push-log add <project> [--branch <b>] [--old <sha>] [--new <sha>] [--by <machine>] [--for T<n>] [--word "..."]
    push-log list [--json] | remove <n>
    pr create <project> --title <t> (--body <b> | --body-file <f>) [--base <b>] [--draft] [--head <branch>] [--reviewer <name|email|id>]... [--update] [--task T<n>]
    pr status <project> [<id>] [--task T<n>] [--json | --body] | list <project> [--json]
    pr merge <project> <id> [--method merge|squash|rebase]

- `commit` builds a private index from the branch tip and commits only the named paths and `--patch` hunks (`--patch`
  repeats; the files apply in the order given, and one that does not apply is named with the files it fails on and
  commits nothing, writing no file; a lone `git format-patch` file lands with its author, and with its message when
  `-m` is omitted: land peers' patches this way, never with `git am` or `git apply --3way` in a shared checkout); it
  refuses secrets (gitleaks), lock files that do not parse, a revert of one of the last 20 commits, the wrong branch,
  a branch that moved twice meanwhile, and a message the project's `commit-msg` hook rejects, and strips AI trailers.
  `toli` as the project commits toli itself on `develop`
  ([development.md](development.md#working-on-toli-itself-in-place-landed-with-bintoli-commit)).
  Besides the project's working branch, `commit` (with `--task` and `--merge` too) lands on: the branch `--branch <b>`
  names, in the checkout when it is on it, else onto that existing local branch from a private index without touching
  the checkout's HEAD, index or working tree (no worktree may have it out; every guard still runs, and the named paths
  are still read from the working tree; push it with `push --sha <commit> --to <b>`); the running task's own branch
  (`--task` or the jawan's task, by the project's `--task-branch` pattern or `toli/<T-id>-*`); and a branch matching the
  project's `--release-branches` globs. It still refuses a checkout that moved since the check, a detached HEAD without
  `--branch`, and `main` or origin's default branch unless the project's mode is `commit` (or it is the project's fixed
  `--branch`); toli's own `main` always, and on toli's own checkout `--branch` only names the branch it is on. Each
  refusal names the flag to pass ([projects.md](projects.md#committing-on-another-branch)). From a task's per-task
  workspace, `--branch` naming another branch than the task's is refused: one task per branch.
  `--branch <new> --from <base>` instead creates `<new>` from `<base>` (`origin/main`, say) holding one commit: the
  named paths' working-tree change against the checkout's HEAD (deletions included) and any `--patch` hunks, applied
  onto `<base>`'s tree, with every check above (the revert guard against `<base>`'s history) and the project's
  declared check. The checkout's branch, shared index and working tree are untouched, so it suits one same-branch
  clone shared by several fixers. It refuses an existing `<new>` (or one created meanwhile), a `<base>` that names no
  commit, a change that does not apply onto `<base>` (naming both), a project's default branch as `<new>` unless its
  mode is `commit`, `--merge`, `--patch-out`, and toli's own checkout.
- `branch` creates a new branch in the clone and switches to it.
- `workspace prepare T<n> --rebase-to <branch> --new-branch` rebuilds a per-task task's own commits (those its
  recorded base lacks) onto `<branch>` (fetched from origin first; a new nightly, say) on a fresh
  `<task branch>-r<n>` branch, switches the task's workspace there and records the new branch and base. The old
  branch is never moved, deleted or pushed. A conflict stops before any branch or checkout changes, naming the
  commit and the conflicting paths; so do uncommitted changes in the workspace and merge commits on the task
  branch. The two flags go together. `--drop-commits` makes the new branch start at `<branch>` with none of the
  task's commits, for a later round that starts over (its earlier fix covered elsewhere); the old branch is kept
  ([projects.md](projects.md#workspace-strategy)).
- `workspace prepare T<n> --adopt-branch <branch>` records `<branch>`, which the task's workspace is on, as the task's
  branch when toli does not follow it by itself (the old branch kept, or commits left out on purpose); the old branch
  is left alone ([projects.md](projects.md#workspace-strategy)).
- `catch-up scan` fetches each project's main and tags and, for a new `vX.Y.Z` release, starts one catch-up jawan for
  the project's working branch (`--branch`) when it is behind (the tick runs it every 10 minutes; run it by hand on a
  release notice); any other checked-out branch, a task's fix or PR branch included, is skipped with one log line.
  `catch-up merge` is that jawan's step: it merges the tag into the working branch's checkout when no one else works in
  it and prints the checks to run and the one push it may make or why the merge stays local, and the `catch-up undo`
  that takes that merge back if the checks fail; it never pushes itself ([projects.md](projects.md#release-catch-up)).
- `workspace` prepares, lists, and prunes per-task branches and worktrees; `prune` also deletes this machine's landed
  local task and work branches, each saved to a bundle first, and the tick runs it every 6 hours
  ([projects.md](projects.md#workspace-strategy)).
- `forge`, `push`, `pr`: GitHub, GitLab, and Bitbucket Cloud; never forced, and only on your word or a standing
  grant ([delivery.md](delivery.md#forges-push-and-pull-requests)). Bitbucket calls authenticate with
  `BITBUCKET_EMAIL` (the Atlassian account email) and `BITBUCKET_API_TOKEN`; an HTTP 401 says what to set.
- `pr create --reviewer <name|email|id>` (repeats) requests each reviewer, resolved to the id the forge takes before
  anything is opened or edited: on GitHub a login, an `org/team` as given, an email by GitHub's user search (public
  emails only), else a login or display name among the users who can be assigned in the repository; on GitLab a
  numeric user id, else a username, name or public email from the user search; on Bitbucket a display name,
  nickname, account id or uuid among the workspace's members, or an email (Bitbucket matches emails only for a
  workspace admin's token). A reviewer that matches no account, or several, is refused with every such one named, and
  nothing is opened. With `--update` the reviewers are added to the pull request's own. When the forge refuses the
  request, its message is followed by each reviewer asked and the id it resolved to (`"Example User" -> example-user`).
- `pr status` prints an `author:` line, the display name and the account's nickname, username or id
  (`Example User (example-bot)`), and `pr list` ends each line with the same; `unknown` when the forge reports no
  author (a deleted account). With `--json` each pull request carries `author` as `{ "name", "login" }`, or `null`
  when unknown.
- `pr status --body` prints only the pull request's description as the forge holds it now (nothing when it is empty),
  so a body edited on the forge can be saved and passed back with `pr create --update --body-file <f>` instead of
  being rebuilt from local files; `--json` always carries it as `body` (`""` when it has none).
- `push` logs each push that moved origin's branch in this machine's `data/pushes.jsonl` (old..new sha, the issuing
  machine and task, the owner's quoted word; inside `exec`, the issuing machine and task by default), and `digest`
  shows the last week's. `push-log add` records a raw `git push` made here from `origin/<branch>`'s reflog; it refuses
  a tracking ref a fetch moved last or a tip that is not origin's branch head (after `git push origin
<sha>:refs/heads/<x>`, pass `--branch <x>`). Without `--branch` it logs the checked-out branch only when that is what
  this clone pushed last: its tip is origin's tracking ref and no other `origin/*` ref got a push at or after it (after
  `git push origin <other-branch>`, pass `--branch <other-branch>`). `--branch refs/tags/<name>` records a raw tag push
  as `push --tag` logs one: the object origin's tag holds, refused unless it peels to the local tag's commit (or the one
  `--new` names). `push-log remove <n>` drops entry n of `push-log list`; `list --json` gives each entry that `number`.
  `push`
  refuses when the repo declares a pre-push hook git would not run (`--no-hooks-ok` pushes anyway) and warns about
  any other declared hook that is not installed ([projects.md](projects.md#git-hooks)); `--branch <b>` refuses, before
  any hook or gate runs, when the checkout is on another branch (the release catch-up's push lines name it). It also
  refuses a checkout on a `release/*` branch or one a live jawan holds, unless `--release-train` says the release
  train itself pushes. `push --sha <commit> --to <branch>` pushes that one commit to origin's `<branch>` whatever the
  checkout is on (a detached HEAD, a local branch that diverged), with no task worktree: never forced, on the same
  word or grant, checkout and hook checks, logged the same way. Its gates run as on a branch push when HEAD has the
  commit's tree; otherwise each (the declared check, `--gate`) needs a sealed pass on the commit's tree already.
- `gate run` runs a long verification command (a gate, such as `just verify all`) once per tree and recipe: a gate
  that already passed on HEAD's tree (at any commit with the same files) is skipped, a running one is waited on instead
  of started twice, and a new one runs in the background so it survives its caller, in one heavy-build slot at one
  slot's share of the cores. It never times out; only a gate with no new output, checkout change or CPU use for
  `--stall` minutes (`capacity.gateStallMinutes`, default 30) is stopped (`stalled`), and a runaway one: over 3 times
  the longest of the recipe's last passes and then quiet for 5 minutes, or printing runners' failure lines for 30
  minutes (`runaway`; slot waits count in neither). A gate whose callers (each `gate run` or `push --gate` that
  started or joined it) have all been gone for a minute leaves the line if it still waits for a heavy-build slot; once
  its recipe runs, it runs on to its end and records its result for `gate check`. A gate only
  `bin/toli spawn` jawans started or joined is stopped when the last of them ends without a continuation. `gate check`
  exits 0 only when this machine's gate runner recorded a sealed pass of the recipe on the tree (HEAD's, which must be
  exactly the checkout, or `--sha`'s commit), for pre-push hooks; a record edited or copied by hand is refused.
  `gate status` lists a project's gates, newest first, each with its id last. `gate stop <sha|id>` stops a running
  gate runner toli recorded for jawans that are all gone, or one whose callers are all gone (cancelling a gate), and
  refuses one a live jawan owns or a live caller waits on (naming it) or no jawan owns; it touches only toli's own
  recorded runners. `push --gate "<recipe>"` runs the gate first and pushes only once
  it passed; a checkout with
  uncommitted edits (other jawans' in a shared clone) is waited on for `--gate-wait` minutes (default 30, 0 refuses at
  once) until they are committed; a pre-push hook that runs only that recipe is skipped (`--no-verify`) for the exact
  gated commit from a clean checkout, and any other push whose project has a pre-push hook runs in one heavy-build
  slot, unless the hook declares it light under the push's environment (`# toli-light-push: NAME=VALUE`) or once its
  gate passed on the pushed tree (`# toli-light-push-after-gate: <recipe>`); a hook declaring
  `# toli-push-slot-at-heavy-step` runs without a slot and takes one at its first `bin/toli build-slot --` step, so
  one that skips its gate on a sealed pass never queues. `push --tag <name>` pushes only that
  local tag (never `--tags`, never moving a tag origin holds); it skips the pre-push hook (`--no-verify`, logged
  `hook-skip`) only when the hook declares its tag-push gates (`# toli-tag-push-after-gate: <recipe>`) and each has a
  sealed pass on the tagged tree, and otherwise runs it as a branch push does, except that a tag sending no commit
  origin's branches lack, through a hook declaring `# toli-tag-push-light-without-new-commits`, takes no slot
  ([delivery.md](delivery.md#gates-long-checks-run-once-per-tree)).

### Jawans and harnesses

    spawn --brief <file>|- [--harness omp|claude|codex|cursor|grok|pi] [--task T<n>] [--project <p>] [--model <m>]
          [--tier light|standard|deep] [--work scout|qa|desk|mechanical|ship|verify|release] [--cwd <dir>] [--max-time <minutes>]
          [--now] [--first] [--replace] [--dry-run] [--json]
    runs [--json] [--active]
    run status <id> [--json] | run log <id> [--lines <n>] | run kill <id> | run replies [<id>] [--all] [--wait <minutes>]
    resume <run> [--note "<text>"] [--max-time <minutes>] [--now] [--json]
    scrub [--since <date>] [--apply]
    harness sync [--check] [--json] | status [--json]
    models show [--harness <h>] [--json] | check [--json] [--fleet] | unset <kind|tier> [--harness <h>] [--fleet]
    models set <kind|tier> <model>[,<fallback>...]|none [--harness <h>] [--fleet]
    hook claude-pre-tool|claude-prompt|claude-session-start|claude-agent (hook JSON on stdin) | lead-build-env
    guidance
    session start|end --pid <n>

- `spawn` starts a jawan in the background on any harness and returns a run id; `runs` and `run` follow it. With
  every jawan slot busy (`capacity.maxRuns`, shared with the lead's native subagents), or while the model API host a
  run failed to resolve still does not, the run is queued and starts when it can; `--now` starts it anyway.
  `--first` queues it ahead of the runs queued without it (behind earlier `--first` runs; its continuations keep it):
  it only reorders the queue, never stops a running run, and still waits for the network hold and `notBefore`.
  `runs` shows each queued run's place (`queue 1 (--first)`).
  A task with a live run refuses a second `spawn --task`; `--replace` stops the live run and starts the new one.
  A brief that merges a release tag (a line saying merge and naming it) that a queued or live release catch-up run of
  the same project clone merges is refused, naming that run; a run in a task worktree never is
  ([projects.md](projects.md#release-catch-up)).
  Runs have no time limit unless given `--max-time`; a run that shows no progress for `capacity.stallMinutes`
  (default 30, or its brief's `Stall: <minutes>` line), or uses its explicit limit, without a report is resumed in the same omp session
  (`capacity.autoResume`, default 3). `resume` lets the lead continue any finished run's session. Under
  `lead.dispatch: "subagents"`, `spawn`, `resume` and queued-run starts refuse in a headless lead turn.
- `scrub` shows, and with `--apply` masks, the secrets already in jawan run logs and session files, with the rules new
  output gets ([redaction.md](redaction.md)): each run's `output.log` and the `*.log` beside it, the session dir the
  run record names (omp's session logs and its raw `N.bash.log`, `N.eval.log` and `local/N.log` output files), toli's
  job and lead session dirs, and `logs/*.log`; nothing outside toli's root and those recorded session dirs, and no
  symlink, is touched. It is a dry run unless `--apply` is given, and prints each file with a count of masked values,
  never a value. `--apply` first keeps each file's original as `<file>.pre-scrub` (mode 0600, never over an existing
  one; [redaction.md](redaction.md#logs-already-on-disk) says how to restore and delete them) and then replaces the
  file atomically, keeping its mode and times. `--since <date>` takes only files modified since then. A run, job or lead
  turn still active, a file another process has open (running services' logs), and a file that changed while it was
  read, are skipped and named (run it again); a file it cannot read or write is `failed` (exit 1) and the rest go on.
  `doctor` has a `redaction` line that warns, with paths and counts, when the last week's logs hold unredacted
  secret-shaped values.
- `harness sync` links skills and commands into every harness and writes the omp subagents `toli-<kind>` with each
  kind's model list; `harness status` shows installed CLIs and logins.
- `models` shows and changes the model each kind of work (`scout`, `qa`, `desk`, `mechanical`, `ship`, `verify`,
  `release`) and each tier runs on: any id the harness accepts, any provider, as an ordered list whose first entry this
  machine can run wins. `check` reads what omp can run here and exits 1 when a list has none; `--fleet` does the same
  on every other machine. The model is picked per kind by `spawn` (`--work`, or the brief's `Work:` line) and by
  native subagents through `agent: toli-<kind>`.
- `hook`, `guidance`, `session`: called by the harness integrations (Claude Code hooks, the omp extension), not by
  hand. `guidance` prints the lead reminder they inject; `session` registers the live lead session.

Details: [harnesses.md](harnesses.md).

### Scheduled jobs and results

    job add <name> --cron "<m h dom mon dow>" --prompt "<text>" [--project <p>] [--machine <m>] [--shape scout|ship] [--tier light|standard|deep] [--max-minutes <n>|none]
    job list [--json] | pause|resume|remove <name> | due [--json] | run <name> | run-due | tick
    job begin <name> --via session|headless [--json] | finish <name> <runId> [--status ok|failed] [--quiet] (result on stdin)
    job results [--unseen] [--json] | ack [--through <stamp>]
    schedule install|uninstall|status
    inbox add --from <machine> --title "<t>" [--via "<how it arrived>"] (body on stdin) | list [--json] [--unseen] | ack [--through <stamp>]
    outbox pull [--json] | pending --for <machine> (its fleet export on stdin) | ack --for <machine> (JSON on stdin)
    outbox list [--to <machine>] [--cancelled] [--json] | cancel <id>|--to <machine> [--why "..."] | expire --older <N>d
    wake [--json] [--pid <n>]

- `job due` lists due jobs; `run-due` runs them (the live session); `tick` is the per-minute OS ticker; `begin` and
  `finish` claim a run and record its result. `finish --quiet` marks an idle run (nothing done, nothing found): it is
  recorded but never unseen, never wakes the lead and is not sent to the coordinator; a failed run is never quiet.
  A headless run's omp session (`state/job-sessions/<runId>/`) is deleted when the run ends ok; a failed or stopped
  run keeps it, and its result names the `omp --session-dir ... --resume ...` command that continues it, until
  `bin/toli prune` removes it ([memory.md](memory.md#pruning)).
- `schedule` installs the ticker (launchd on macOS; a systemd user timer on Linux when `systemctl --user` works,
  else crontab).
- `inbox` holds messages from jawans and other machines; `wake` takes everything new once, for the chat. It takes
  nothing while a headless lead turn holds the inbox, and with `--pid` (the omp extension's own) nothing for an omp
  other than the registered interactive session ([sardars.md](sardars.md#the-lead-on-each-machine)). `inbox add`
  names each item `<stamp>-<from>.md`; a file written into `data/inbox/` by hand under another name is listed from
  `unknown` with its modification time as its stamp, so it wakes once and `ack --through` that stamp covers it.
- `outbox pull` is what the minute tick runs on a machine that takes no inbound ssh (`inbound: false`): it fetches
  what every other machine queued for it (`outbox pending` there), applies it here and acknowledges it (`outbox ack`
  there), so each item is applied once ([fleet.md](fleet.md#machines-that-take-no-inbound-ssh)). Run by hand, it also
  tries the machines the tick backs off ([fleet.md](fleet.md#unreachable-machines)).
- `outbox list` shows what waits to be sent and what a live process is sending now (to whom, kind, age, state;
  `--cancelled` what was given up and why); `outbox cancel` and `outbox expire` move items to
  `state/outbox/cancelled/` with an inbox note. Nothing is dropped silently, and nothing expires by itself
  ([peers.md](peers.md#the-queue)).

Details: [jobs.md](jobs.md).

### Machine helpers

    helper list [--json] | install <name>|--all | uninstall <name>|--all | run <name> | status [<name>] [--json]

Private per-machine scripts on launchd, systemd, or crontab ([helpers.md](helpers.md)).

### Memory and cleanup

    memory [--json] | stale [--json] | archive <file> <line-or-id> --reason "<text>" [--force]
    prune [--apply] [--json]
    migrate [--dry-run] [--json]

Budget, ageing, and retention rules: [memory.md](memory.md). `migrate` moves data from older layouts
([projects.md](projects.md#moving-data-from-the-old-layout)).

### Machines

    sync [--all]
    resources [--json]
    capacity set <key>=<value>... --reason "<why>" [--by "<who>"] [--json] | log [--lines <n>]
    build-slot -- <command...>
    disk keep [--dry-run] [--floor <GB>] [--json] [--background]
    disk alert
    fleet status [--json]
    fleet connectivity [--json]
    fleet queues [--json]
    fleet health [--json]
    fleet work [--json]
    fleet push [--json]
    fleet questions [--json]
    fleet releases <project>@<machine>... [--health <project>=<url>]... [--main <branch>] [--json]
    fleet say "<text>" [--key <key>] [--os <uname>] [--to <machine,...>] [--wait <seconds>] [--json]
    fleet start [--session <s>] [--window <w>] [--harness <h>] [--key <key>] [--message "<text>"]
          [--attach "<command>"] [--os <uname>] [--json]
    fleet export | sync
    fleet check [--json] [--wake | --dry-run] [--local]
    fleet reboot [--drain [--wait <minutes>] [--back <minutes>]] [--self] [--json]
    fleet drain pause [--minutes <n>] [--json] | status [--json] | resume [--json]
    pick [--project <name>] [--shape ship|scout] [--verify] [--title "<t>"] [--brief <file>] [--force] [--json]
    ledger add <project> <KEY>... --state built|bundled|verified|released [--release <r>] [--task <id>]
    ledger remove <KEY>... | list [--fleet] [--json]
    claim check <KEY>... [--task <id>] [--verify] [--json]
    exec [--task <id>] (prompt on stdin; runs here only)

- `sync`: `git pull --ff-only` here, or on every machine with `--all`.
- `resources`, `fleet status`: capacity and queue of this machine and of all machines. `fleet queues`, `pick`:
  machines ranked by queue depth, shortest first, and the one for a task
  ([fleet.md](fleet.md#capacity-and-picking-a-machine)).
- `ledger`: this machine's release ledger, the tickets a release rail holds as built, bundled, verified or released;
  published with the queue, so `pick` and `delegate` on every machine refuse a ticket in any ledger (`--force` places
  it anyway) and `ledger list --fleet` shows every machine's ([fleet.md](fleet.md#release-ledgers)).
- `claim check`: whether each ticket key is free to work on, asked once per candidate key before a fix starts.
  `taken:` names every machine with an open task about the key (the asking task left out: `--task`, else
  `TOLI_TASK`) and every release ledger holding it; `free:` when none does; exit 2 when any key is taken. A machine
  that does not answer is read from its last snapshot, marked `cached`. A claim made only in the ticket's own
  comments is not visible to it ([fleet.md](fleet.md#is-a-ticket-free)).
- `capacity set`: change `capacity` in `config/machine.json` (`maxRuns=7`, `buildSlots=2`, `<key>=default` to drop
  one) with the reason; `logs/capacity.log` records who changed what and why, and the minute tick records an edit
  made to the file directly as made outside toli. `capacity log` prints its last lines
  ([fleet.md](fleet.md#who-changed-the-capacity)).
- `fleet health`, `fleet work`: one table of every machine's CPUs, CPU use, load, RAM, swap and disk with a TOTAL
  row, and what every machine is doing (its lead, the jawans running with their task, open tasks and unpushed
  commits per project); both read each machine with plain tools over ssh, whatever toli release it runs
  ([fleet.md](fleet.md#fleet-health-and-work)).
- `fleet push`, `fleet questions`, `fleet releases`: every clone's branch, unpushed commits, ages, dirty files and a
  push its newest report says is blocked; every open question across the fleet as one numbered list; where each
  project's releases stand on the machine that cuts them. `fleet say` types one message into every other machine's
  lead in tmux, submits it with the harness's one submit key (omp: Ctrl+S, which steers into a running turn; never
  Enter) and prints each machine's ok/fail line as it answers, within `--wait` seconds per machine; `fleet start`
  starts the lead in tmux on every other machine where none runs ([fleet.md](fleet.md#fleet-health-and-work)).
- `fleet check`: idle machines (no running jawan, spawn run or native subagent) with queued work for a project
  cloned there, and active tasks no live run works on, on every reachable machine; `--wake` posts the findings as one
  inbox item; `--local` reports this machine's own backlog (what the coordinator reads over ssh). When at least two
  and more than half of the other machines are unreachable the same way (names do not resolve, no route or timed out,
  off the network, connection refused), it prints one `network fault` line for them instead of one line per host. The
  coordinator's tick runs it every `oversight.fleetCheckMinutes` (default 60), away mode included
  ([fleet.md](fleet.md#oversight)). Its landing guard offers, verifies, asks a PR for, or tells the owner of every
  piece of work not in its project's integration branch once per tip, and names it until it lands
  ([fleet.md](fleet.md#landing-guard)); `--dry-run` only reads (no fetch, talk, delegation or record).
  A machine others depend on (the coordinator, or one with `battery.serves`) that is discharging under
  `battery.alertPercent` (default 30) is named in it and alerts the inbox itself every 15 minutes
  ([fleet.md](fleet.md#low-battery)).
- `fleet reboot`: reboot every other fleet machine in one wave (`--self`: this one too, last), on the user's word
  only, printing what it cut (gates, push checks and jawans still running). `--drain` first pauses new dispatch on
  them, waits up to `--wait` minutes (default `reboot.drainWaitMinutes`, 30) for running gates and push checks to
  finish, reboots, then resumes dispatch on each machine as it comes back (within `--back`, default 10 minutes; a
  pause ends with the boot it was set in either way). `fleet drain pause|status|resume` is each machine's own step:
  pause new jobs here (`--minutes`, default 60), show the gates, push checks and jawans running here, or resume
  ([fleet.md](fleet.md#rebooting-the-fleet)).
- `build-slot -- <command...>`: run a heavy build in one of this machine's heavy-build slots (`capacity.buildSlots`),
  waiting while all are busy; jawans' cargo goes through it on its own ([fleet.md](fleet.md#heavy-build-slots)). It
  refuses a build outside the registered clones, toli's task worktrees and toli's checkout unless
  `TOLI_BUILD_PLACE_OVERRIDE="<why>"` is set, which is logged ([disk.md](disk.md#builds-outside-the-clones)), and a
  long-running dev server or watcher (`just dev`, `npm run dev`, `vite`, `cargo watch`, `--watch`): build under the
  slot, run the app outside it ([fleet.md](fleet.md#heavy-build-slots)).
- `disk keep`: free rebuildable build output, oldest first, when the disk is under its floor (`capacity.diskKeepGB`,
  capped at 15% of the disk) and until it is back there; still under it after the normal steps, every `target/` goes
  that no live build (cargo or rustc, held build slot, running gate) uses, and a run still under the floor names the
  ones it left (`left in use:`). It also runs before every jawan start, and every tick starts it detached (the tick
  never waits on it), so low disk never stops work; a live pid in
  `state/disk-keep.pause` pauses it for up to 2 hours after the file was last written ([disk.md](disk.md)). With
  `capacity.diskKeep: false` it runs only by hand: before jawan starts and in the tick toli deletes nothing and only
  alerts the inbox, once per 6 hours, when free disk is under 10 GB (or the emergency level). By hand it also flags,
  never deletes, build folders and worktrees outside the clones (`flagged, not deleted:`,
  [disk.md](disk.md#builds-outside-the-clones)); `--background` (the tick's detached keeper) skips that scan.
- `disk alert`: post that low-disk alert now, naming the biggest build folders and what the keeper would trim from
  sccache and clean from Go's build cache, deleting nothing.
- `exec` runs a prompt in headless omp on this machine and refuses one from another machine; `remote` (any form)
  refuses and points to `pick` and `delegate` ([sardars.md](sardars.md)).

Details: [fleet.md](fleet.md).

### Peers (HTTP messaging)

    peer init | status [--json] | list [--json] [--verbose] [--introduced-by <peer>] | apply (envelopes on stdin) | introduction --from <introducer> (certificate on stdin)
    peer serve | listen on|off | set [--port <n>] [--bind private|<ip,...>] [--interfaces <name,...>|none]
      [--ssh-fallback on|off] [--introducer-cap <permission,...>] [--open-networks <cidr,...>|none]
    peer add <host[:port]> [--fleet] [--code NNNN] [--verbose] [--by owner|sardar] [--why "..."] | requests [--json]
    peer accept <request> [--by owner|sardar] [--why "..."] | decline <request> [--why "..."]
    peer trust <peer> --key <key> --via <relay> [--by owner|sardar] [--why "..."]
    peer allow|deny <peer> <talk|delegate|share|answer|status|introduce> [--why "..."] | remove <peer> [--fleet] [--why "..."]
    peer introduce <peer> --fleet|--to <box,...> [--grants <permission,...>] [--by owner|sardar] [--why "..."]
    peer introduce --status <peer> | --sync | --emit-trust-script <peer> | remove --introduced-by <peer> [--why "..."]
    peer flush <peer>|--all [--json] | pull [--json] | stats [--peer <p>] [--json] | ask <peer> status [--json] | rotate
    peer ping [<peer>...] [--json] [--verbose]
    peer scan [--netbird] [--tailscale] [--subnet <cidr>] [--port <n>] [--json]

- `peer init` makes this installation's identity (an Ed25519 key and a TLS certificate in `config/peer/`); `upgrade`
  and the listener run it too. `peer status` shows the fingerprint to compare when pairing; `peer list` the paired
  peers, each `reachable`, `degraded`, `unreachable` or `unknown` as the heartbeat last found it and when it was last
  seen, with their permissions and addresses ([peers.md](peers.md#plain-causes)).
- `peer apply` is the ssh transport's receiver: signed envelopes on stdin, one receipt each on stdout, with the same
  checks as over HTTPS ([peers.md](peers.md#the-envelope)).
- `peer serve` runs the HTTPS listener in the foreground; the lead service starts it by itself while `peer.listen`
  is on (the default). `peer listen off` stops it and keeps it off (this machine then pulls from its peers); `peer
set` changes the port (47123), the bind (`private`, the default, or a list of addresses) and whether a paired peer
  may still get messages over ssh when HTTPS fails ([peers.md](peers.md#the-listener)).
- `peer add <host>` pairs with a toli on the office network (`peer.openNetworks`, NetBird's 100.64.0.0/10 by
  default) at once, both ways, with no code; `--fleet` on the coordinator also pins every fleet box from its signed
  roster and pairs with each one ([peers.md](peers.md#talking-on-the-office-network)). From anywhere else it asks
  that machine to pair; there `peer accept <request>` prints the code on its own line,
  `Pairing code: NNNN (tell this to <name>'s requester)` (10 minutes by default, `peer.codeTtlMinutes`; one use, 3
  tries), and the fingerprint apart in
  colon-joined groups of eight; its owner or Sardar relays only the `Pairing code:` digits, and
  `peer add <host> --code NNNN` finishes. Pairing
  grants every permission; `peer deny|allow` revokes or restores one, `peer remove` revokes the peer. The Sardar runs
  these only with `--why`, and every one is logged with who and why ([peers.md](peers.md#pairing)).
- `peer trust <peer> --key <key> --via <relay>` pins a peer that neither side can reach (both refuse inbound
  connections), with the key `peer status` prints there, passed on by its owner; its messages then go through
  `relay`, a paired peer both reach, sealed for the recipient and signed by the sender ([peers.md](peers.md#relay)).
- `peer flush` sends what waits for a peer now (the tick does it every minute), `peer pull` takes what peers hold
  for this machine when its listener is off, `peer stats` compares how long HTTPS and ssh deliveries took,
  `peer ask <peer> status` asks a peer what `resources` and its task list say there (its open tasks with their
  titles, at most 10, secrets masked), and `peer rotate` replaces this machine's key and certificate
  ([peers.md](peers.md#delivery)).
- `peer ping` runs a heartbeat round now (the tick runs one every minute) and prints the connectivity table that
  `fleet connectivity` reads: each paired peer `up`, `degraded` or `down`, since when, and why
  ([peers.md](peers.md#heartbeat)). `peer add`, `peer ping` and `peer list` say why a peer cannot be reached in words
  and what to do next; `--verbose` adds the raw error ([peers.md](peers.md#plain-causes)).
- `peer scan` lists the toli listeners that answer on NetBird's and Tailscale's peers and an optional private
  `--subnet` (at most a /22); it never pairs ([peers.md](peers.md#finding-peers)).

Details: [peers.md](peers.md).

### Working on toli itself

    self sync [--json] | status [--json]

- Changes to toli are made in place, in this checkout on `develop`, and land with `bin/toli commit toli` after
  `just check` ([development.md](development.md)); there are no worktrees.
- `self sync` installs the checkout's HEAD as the runtime the live session runs (a snapshot under `~/.toli/runtime/`,
  named by `state/runtime`), only after the snapshot loads; `commit toli`, `sync` and `upgrade` do it themselves when
  a runtime is installed, except `commit toli --merge`: run `just check` on the merge, then `self sync`.
  `self status` says which code `bin/toli` runs ([development.md](development.md#the-live-session-runs-an-installed-runtime)).
