# Scheduled jobs

Say it in plain words; the lead turns it into a cron schedule and confirms:

    /schedule add every day at 5 pm, summarise yesterday's commits in billing-api

becomes

    bin/toli job add billing-daily-summary --cron "0 17 * * *" --prompt "Summarise yesterday's commits..." --project billing-api --shape scout

`/schedule list|pause|resume|remove` manage them the same way.

## Defining a job

    bin/toli job add <name> --cron "<m h dom mon dow>" --prompt "<text>" [--project <p>] [--machine <m>] [--shape scout|ship] [--max-minutes <n>|none] [--thinking <level>]

- `--cron` is read in the machine's local time zone, never UTC: on a machine at UTC+05:30, `0 */2 * * *` fires at
  even local hours, which are 00:30, 02:30, ... UTC. A job removed and added again starts its schedule afresh from
  the moment it was added.
- `--shape scout` (the default) reads and reports only; `ship` may commit on the current branch with
  `bin/toli commit`.
- `--machine` pins the job to one machine; without it every machine that has the job in its `config/jobs.json`
  runs it.
- `--max-minutes` is the deadline of each headless run (`maxMinutes` in the job's entry; default 30 minutes, `none`
  for no deadline; edit `config/jobs.json` to change it for an existing job).
- `--thinking` is the thinking level of each headless run (`thinking` in the job's entry), passed to omp as
  `--thinking <level>`: one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `auto`. Without it omp
  picks the level itself, which may be low for a long orchestration prompt; set it on a job whose runs skip
  required steps. Edit `config/jobs.json` to set or change it on an existing job; `job list` shows it as
  `thinking=<level>`, and the run's `Model:` line names it.
- Jobs live in `config/jobs.json` on each machine.

    bin/toli job list [--json] # schedule, next run, shape, project, machine, running, last result
    bin/toli job pause|resume|remove <name>
    bin/toli job run <name> # run once now, headless, regardless of the schedule

`job list` shows each active job's next run in this machine's local time with its zone
(`next=2026-03-04 11:00 Europe/Berlin`; cron schedules are read in local time), `(overdue)` once that window has
passed by more than 10 minutes with no run, `next=on <machine>` for a job pinned to another machine, and a paused
job as `paused since <time>`. `--json` adds `nextRun` (ISO, null when paused, elsewhere or never) and `timeZone`.

## Job health

`bin/toli doctor` (its `jobs` section) and `bin/toli digest` (its `job health` block) sweep the jobs here:

- overdue: an active job for this machine whose next run passed more than 10 minutes ago with no run recorded
  since its last one (or since it was added): the tick is not running, or something holds it. The line names the
  missed window and the last run, and what holds new jobs when something does (a disk hold, a dispatch pause, its
  model's limit). Doctor warns.
- paused: every paused job with when `job pause` paused it (`an unknown time` for one paused before toli recorded
  it, or set `enabled: false` by hand). Listed, not warned: pausing is a choice.
- missing: a job that will not run, or went away, with the reason: its cron does not parse, it is pinned to a
  machine that is not this one, in `config/fleet.json` or a paired peer, its project is not registered here, or it
  is in `state/jobs.json` but no longer in `config/jobs.json` without a `job remove` (the file was edited or
  replaced). Doctor warns. A job taken out with `job remove` is listed for a week as `removed <time>` (ok):
  `job remove` keeps that record in `state/jobs.json`, and adding the name again clears it.

## When and where jobs run

Jobs never run inside your chat. Every minute something checks for due jobs and starts each in its own headless
`omp -p` session in the background:

- while a lead session is open on omp, the toli extension does it (`bin/toli job run-due`);
- otherwise the OS ticker does (`bin/toli job tick`, installed by `bin/toli schedule install`: a launchd agent
  `com.toli.tick` on macOS; on Linux and WSL2 the systemd user units `toli-tick.service` + `toli-tick.timer` when
  `systemctl --user` works, else a crontab line tagged `# toli tick`; `TOLI_SCHEDULER` forces one). The ticker
  leaves due jobs to a live session when there is one. Installing (or, on systemd, uninstalling) the launchd or
  systemd tick also removes a `# toli tick` crontab line, such as the one a v0.1.0 Linux machine got; until then
  `schedule status`, doctor and the setup checklist warn about the leftover line (two ticks a minute). The tick and
  helpers record the bun and PATH found at install time, skipping bun's `bun-node-*` temp dirs (a reboot deletes
  them); those three also warn when the tick's recorded bun no longer exists (`bin/toli schedule install` fixes it).
  `schedule status` and doctor also warn when the installed tick runs bun without `--no-env-file` (so does doctor, and
  `lead status`, for the lead unit), as a unit from v0.7.5 or earlier does: it loads toli's own `.env` into everything
  it starts until `bin/toli schedule install` (`bin/toli lead install`) rewrites it.
  `toli-tick.service` is `KillMode=process`, so the disk keeper, update check and `fleet check --wake` the tick
  starts in the background keep running after it exits; a unit written before T1128 kills them with the tick, and
  `bin/toli schedule install` rewrites it.
  A tick has a deadline of 3 hours (as long as a job run may go unreported): one still running then, under any of
  the three schedulers, stops the job runs it started, logs `tick: past its deadline of 180 min, stuck in <step>` to
  `logs/tick.log` and exits 124, so a hung tick never holds later ticks for longer. `toli-tick.service` carries
  `TimeoutStartSec=185min` as a backstop; a unit written before T4878 has none (`infinity`), and
  `bin/toli schedule install` or `bin/toli upgrade` rewrites it.
  A finished tick does not hold up the ones after it either: once its work is done (job runs included) it exits
  within 10 s even if something (a peer connection, say) still holds the process, and logs
  `tick finished, but something still held the process 10 s later: exiting` to `logs/tick.log`.

Each tick first records when it started, in `state/tick-last.json`. `bin/toli doctor` fails (`fail tick`) when the
tick is installed and the last one started more than `tick.staleMinutes` ago (config/machine.json, default 10): the
scheduler stopped starting it. On macOS, when launchd's `com.toli.tick` last exited 126, it names macOS folder
protection and the fix (Full Disk Access for bun, or a checkout outside Desktop, Documents, Downloads and iCloud
Drive, then `bin/toli schedule install`). Installed with none recorded yet is a warning; no tick installed, no
check. The end of `bin/toli upgrade` and `bin/toli setup status` print it as a warning, beside the lead service's
check (docs/sardars.md). On systemd a stale tick may still be running in `toli-tick.service` (`activating`: a oneshot
service stays so until its tick exits, and its timer starts no other tick meanwhile). Doctor then names that tick's
pid and start time instead: if `logs/tick.log` shows it waits on no job run, it is hung, and
`systemctl --user stop toli-tick.service` ends it; the timer starts a fresh tick within a minute.
`bin/toli schedule install` restarts only the timer and leaves such a tick running, so it prints the same when it finds
one. launchd likewise starts no other `com.toli.tick` while one still runs: doctor then names that tick's pid and
`launchctl kill SIGTERM gui/<uid>/com.toli.tick` (`sudo -n launchctl kill SIGTERM system/com.toli.tick` for a
LaunchDaemon) as what ends a hung one; `bin/toli schedule install` reloads the job, which ends it too.

A machine that was asleep through a scheduled minute runs the job once to catch up, not once per missed window. A
claimed job is never run twice: a slot that falls due while the job's previous run is still in flight is skipped and
recorded once, as `data/jobs/<name>/<slot stamp>-skipped.md` ("tick <slot>: skipped, run <runId> in flight since
<start>") and one line in `logs/tick.log`; such records are quiet (listed by `job results`, never a wake), and the
skipped slots collapse into one catch-up run after the run ends. A run still marked running after 3 hours is recorded
as failed so the schedule resumes. Each headless run is stopped at its job's deadline (`maxMinutes`, 30 minutes
unless set; a rate-limit retry counts against the same deadline) and sooner when it shows no progress for
`capacity.stallMinutes`. A run stopped at
its deadline that never called `job finish` records the result `status: timed-out`, never `ok` (a slow or swapping
machine once kept a 4-minute job running for 2 hours). A timed-out run is due again at once, one time: the retry's
result says `- retry: yes`, `job list` shows `next=now (retry of a timed-out run)` until it starts, and a retry that
times out too waits for the next scheduled window. On macOS each headless run holds a sleep assertion while it runs
(`caffeinate -i -s -w <toli pid>`: no idle sleep, no system sleep on AC power, released when the run ends or toli
exits), so a sleeping Mac never cuts a run off mid-way; closing the lid still sleeps it. A job whose
`maxMinutes` is not a whole number of minutes (or `null`), or whose `thinking` is no level omp takes, is refused
before it starts.

Scheduled runs follow fixed rules: never push, merge, or open a PR, and never ask questions; anything that needs
your decision goes into the result. A run never answers, approves or says yes for you, by `bin/toli talk`,
`bin/toli task answer`, `bin/toli delegate` or any other message, to a question that needs your word (a push, merge,
PR or release without a standing grant, anything destructive or that discards uncommitted work, secrets, peer pairing
or permissions); that question goes into the result too. A recommended option is not an answer: a held task waits
for your own reply, so a run never acts on its options. toli enforces this for a headless run (its omp carries
`TOLI_JOB_RUN=<job> <runId>`): `bin/toli task answer` is refused, as are `task add` and `task start` whose title,
notes or brief name a held task, and `spawn` and `resume` of anything but scout work (a jawan's brief could merge,
push, tag or open a PR) or of work naming a held task. Holds, `talk`, findings filed with `task add` and scout jawans
stay open to it, and a jawan it starts runs free of these refusals. The run finishes with
`bin/toli job finish <name> <runId>`, which writes the result to `data/jobs/<name>/<stamp>.md`, named by when the run
started, so a job's files sort by when each run began. `job results`, wakes and `job ack --through <stamp>` go by when
a result arrived (its `finished` line). On a worker machine the result is also sent to the coordinator's inbox
([fleet.md](fleet.md)).

A headless run whose agent exits 0 without calling `bin/toli job finish` still printed its final message, and that
message becomes the result: it leads the result file (so the wake summarises it), with toli's note and the whole
captured output (stdout and stderr) after it. The status is `ok` when a line of the message starts with one of the
verdicts the job's prompt asks its result's first line for (the capitalised start of each quoted template after
"first line", such as `TAGGED` in `the first line is 'TAGGED <tag> at <UTC>'`), and `unfinished` when it states
none, or printed nothing; a job whose prompt names no such verdict takes any non-empty message as `ok`. An
unfinished run keeps its omp session for the resume command, like a failed one. A job's last 3 ok headless runs keep
theirs too, so a run that ended ok but short of its work can be examined; a fourth ok run deletes the oldest of them
(the list is `okSessions` in `state/jobs.json`). A result toli records names the session's resume command, and
`bin/toli prune` removes every kept session once it is as old as job results may get.

A result's `Needs <you>:` (or `Needs you:`, `Decision needed:`) line opens with what is new for you, the item
first. When nothing new needs you, it opens with `none`, `nothing`, `unchanged`, `not repeated`, `n/a` or a bare
`no`, and context may follow (`Needs <you>: none. FYI: ...`, `Needs <you>: nothing new (see bin/toli needs)`,
`Needs <you>: unchanged items in the needs queue`); the wake does not mark such a result `[needs you]`. A line that
opens with anything else (`Needs <you>: power-cycle <box>`, `Needs <you>: no rush, but approve ...`) marks it, as does
an explicit ask anywhere in the result (`Please approve`, `Should I ...?`). The headless run's rules tell every job
this. The same line in a worker's result forwarded to the coordinator's inbox is read as any inbox item is
([sardars.md](sardars.md#hide-sardar-chatter)).

A run that found nothing to do and changed nothing (an idle tick of a frequent job) finishes with
`bin/toli job finish <name> <runId> --quiet`. The result is written and the run counts as usual (last run, last
status, run history, `job results`), but it is never unseen: it does not wake the lead, does not show in the digest
and is not sent to the coordinator. `--quiet` applies only to an `ok` run: with `--status failed` the result posts as
usual.

## Rate and usage limits

A headless run that stops on a provider's rate or usage limit retries once on another model when one is allowed
([harnesses.md](harnesses.md)). When the limit names its reset (a reset time, `retry-after-ms`, `retry-after` in
seconds), toli records it for that harness and model (the model name carries its provider or account) in
`state/job-limits.json`. Until the reset, every job on that model skips its due runs, unless its retry model is free
of a limit; each such job posts one inbox item, `job <name> paused until <time>`, and nothing else. After the reset
the job runs once to catch up and carries on as usual; a run on the model that gets through lifts the pause early.
`bin/toli job run <name>` always runs. The run that hit the limit still posts its failed result, and a limit that
names no reset pauses nothing: the next due run tries again.

## A broken login

A run whose output says its sign-in failed is recorded `failed: auth`, whatever its exit code: omp's `No API key
found for <provider>`, a provider's `authentication_error` or `401 Unauthorized`, or a tool's `sign-in expired`,
`token has expired`, `not logged in` or `signed out`, in a failed run's output tail or the first lines of a clean
run's final message (or a `job finish` result). The result opens with the failing line and a `- fix:` header line
with the command that fixes it (`run tracker login`, `/login` in omp, or the provider key to set), and the wake marks
it `[needs you]`. One outage raises one result: while the job's previous run failed on a login too, the next is
recorded quiet (in `job results`, never a wake and never forwarded). The first run that gets past it clears that,
so the next outage is raised again. A jawan run whose output says the same is recorded `failed`, its outcome naming
the line and the fix.

## Auth broker down

A headless run whose omp stops at startup because its auth broker is unreachable (`Auth broker at <host:port>
unreachable`) is not a run: it posts no result, its claim is released and the job stays due. Until the shared
broker backoff ends (30 seconds, doubling with each failure in a row, at most 10 minutes, in `state/broker-down.json`)
the tick starts no job and logs `due jobs not started: <names>: auth broker unreachable ...`; the job health sweep
names the outage as what holds an overdue job. The first omp run that gets past startup ends the outage. The tick
posts one `broker down on <machine>` inbox item per outage ([sardars.md](sardars.md#auth-broker-down)).

## Owner holds

When a project's owner holds its release steps ("prepare 3.5.7 only, nothing merged or tagged until I approve"),
write it under `## Holds` in that project's `data/projects/<name>/notes.md`, one dated line per hold, and delete the
line when the owner lifts it. Every scheduled job run and headless lead turn carries each project's non-empty
`## Holds` section and the rule never to order or perform a merge, tag, pin, promote or push on a held project: the
run lists the step it would have taken instead.

## Results reach you

On the same minute, `bin/toli wake` picks up new job results and inbox items, and the harness brings them into the
chat (how each harness does it: [how-it-works.md](how-it-works.md#results-find-you)); with no lead session open,
the lead service takes them in a headless turn ([sardars.md](sardars.md)). The lead relays what matters in plain
words and dispatches any follow-up work to jawans. Results stay in `/bearings` and `bin/toli digest` until
acknowledged:

    bin/toli job results [--unseen] [--json]
    bin/toli job ack [--through <stamp>]
    bin/toli inbox list [--json] [--unseen]
    bin/toli inbox ack [--through <stamp>]

An ack covers only what a reader was shown, so a result that arrives while the lead is busy is never acknowledged
unseen. Each wake ends with the exact commands for the items it showed (`--through` the newest one per stream), and
the digest's Next block gives the same for the results it lists. A plain `ack` covers up to the newest item a wake,
`inbox list` or `job results` has shown; anything newer stays unread and wakes the lead again. The shown mark is one
per machine, not per session: with two sessions open, one may have shown what the other has not, so ack with the
`--through` commands your own wake or digest printed. Results delivered by a toli that predates the mark wake the
lead once more after the upgrade, then ack as usual.

## The ticker

    bin/toli schedule install      # run bin/toli job tick every minute
    bin/toli schedule status
    bin/toli schedule uninstall

Besides due jobs, every tick retries the outbox (results, alerts, delegations, delegated-task reports and `talk`
messages waiting for an unreachable machine), marks stale runs as failed, once a week posts the
`bin/toli prune` dry run to the inbox ([memory.md](memory.md#pruning)), and every day starts the update check in
the background ([install.md](install.md#update-check)). It also runs oversight that no job prompt can switch off,
away mode included: an active task whose jawan died (a reboot, a dead lead session, a subagent that ended with its task
still active) is re-dispatched and held when that re-dispatch dies again within the hour, other active tasks no live
run works on go to the inbox once, and on the coordinator `bin/toli
fleet check --wake` runs hourly to name idle machines with waiting work ([fleet.md](fleet.md#oversight)). A job's prompt
never skips itself because the user is away (`state/afk`): away mode changes who is asked, not what is checked.
Optional `pre-tick` and `post-tick` hooks in `local/hooks/` run around it ([helpers.md](helpers.md#hooks)). Tick
output goes to `logs/tick.log`.

For a machine's own recurring chores (disk cleanup, backups) that do not need an agent, use a
[helper](helpers.md) instead of a job.
