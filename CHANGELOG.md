# Changelog

Every toli release is an annotated git tag `vX.Y.Z` (semver) with a section here. `just release` writes new sections
from the commits since the previous tag; `bin/toli upgrade` prints the sections between your version and the new
one. See docs/releasing.md.

## v0.9.0 - unreleased

### Added

- A scheduled job can set omp's thinking level for its headless runs: `bin/toli job add --thinking <level>`, or
  `thinking` in its `config/jobs.json` entry, passed to omp as `--thinking` (T5200). Without it omp picks the level, and
  a low pick had a long orchestration job skip required steps. A job's last 3 ok headless runs now keep their omp
  session too, so a run that ended ok but short of its work can be examined (docs/jobs.md).
- `bin/toli commit --patch-out --onto <ref> [--fetch]` builds a patch of the named paths on a chosen base, so a
  release install (detached at a tag) can still hand back a patch for a moved `develop`.
- `bin/toli pr create --reviewer <name|email|id>` requests reviewers on GitHub, GitLab and Bitbucket, and
  `bin/toli pr status --body` prints the live PR or MR description (`body` in `--json`).
- `bin/toli workspace prepare --adopt-branch` adopts a task branch that was cut again elsewhere (T5178).
- The disk keeper prunes Docker's build cache first when under the disk floor and nothing builds or pulls (T1293),
  logs each step's start as it happens, and leaves a regrown folder alone only when it is small (T1429).
- `bin/toli workspace prune` keeps worktrees a live task or jawan holds (T1144) and removes finished worktrees with
  submodules once every submodule is clean and pushed (T1329, T5232).

### Changed

- Scheduled job runs and headless lead turns carry each project's `## Holds` notes section and never merge, tag,
  pin, promote or push a held project; they list the step they would have taken instead (T5158, docs/jobs.md).
- The fleet counts a delegated task's running subagents as jawans, so a busy machine no longer reads as idle
  (T5219).
- Jawans, headless lead turns and job runs no longer inherit the user's tmux session (T4906).
- A broken model login fails the job run, alerts once and pauses the lead instead of retrying (T5046); a long
  rate-limit retry-after pauses headless lead turns (T5040).
- Ticks skipped while a job run is still in flight are recorded once and collapse into one catch-up run (T525).
- A delegated report clipped for length keeps its `Verdict:` and `Result:` lines first.

### Fixed

- `bin/toli project check` now tells the check the commit its files make, as `TOLI_CHECK_COMMIT` (T5187). A check
  that judges committed content, such as a push gate's guards over `<base>..HEAD`, judged HEAD while the fix sat
  uncommitted, so a commit renaming migrations after a merge was refused by the very check it fixed. The variable is
  HEAD on a clean checkout and otherwise an unreferenced commit of exactly the checked files on HEAD (and the commits a
  `git merge` in progress merges); a recipe takes `${TOLI_CHECK_COMMIT:-HEAD}` as its tip (docs/projects.md "Build
  check").
- The tick no longer re-dispatches a native subagent that ended with its report (T5090). A lead that kept its task
  active after its subagent ended (verify slices out, say) got the brief spawned again 15 minutes later, a duplicate
  run rebuilding the same work. Only a jawan that died without finishing (a reboot, a dead lead session, a lost
  supervisor) is re-dispatched now; the digest's Next block lists the finished one as
  `is active, jawan <id> finished ... : close or re-dispatch` (docs/fleet.md).
- A hung tick no longer blocks every later tick (T4878). `toli-tick.service` was a oneshot with
  `TimeoutStartSec=infinity`, so one `bin/toli job tick` that never settled sat in `activating` for hours and the timer
  started no other, stalling peer pulls and the outbox. Every tick now has a 3-hour deadline under systemd, launchd
  and crontab alike: past it, it stops the job runs it started, logs
  `tick: past its deadline of 180 min, stuck in <step>` and exits 124. The systemd unit carries
  `TimeoutStartSec=185min` as a backstop (`bin/toli schedule install` or `bin/toli upgrade` rewrites an older unit). A
  headless run whose omp exited is done even while a process it left behind holds its output open (docs/jobs.md).
- A finished tick exits within 10 seconds even when a peer connection still holds its process (T1087, T703), and
  doctor names a launchd tick that is still running and how to end it (T5170).
- `bin/toli commit` refuses a branch that moved back or was rewritten while committing, instead of dropping the
  commits in between; hooks run in the commit's staged tree and see the new commit's parent (T1285, T969); the
  secrets scan compares against the commit's parent (T1108); peer patches land through `--patch`, never
  `git am --3way` (T4952).
- `bin/toli project check` during a `git merge` is scoped to the merge (T1349).
- A changed-files check gate's pass is keyed on the merge base with origin's integration branch
  (`TOLI_CHECK_BASE`), and counts only against that same base in `gate run`, `gate check`, `commit`, `push --sha`,
  `pr create` and the pre-push hook, so a pass for one base is never reused for another. Passes recorded before the
  upgrade carry no base and run once more (T1635).
- A delegated task's brief never loses to an older brief with the same task id on the receiving machine: it is
  saved as `T<n>-from-<delegation id>.md` when `T<n>.md` exists, never overwriting it, and the task records which
  file is its brief for `task show`, re-dispatches and stale-task hints (T5264, docs/sardars.md).
- `bin/toli build-slot` on Linux no longer has systemd-run expand `${var}` in the command before the shell runs it,
  so a gate line using `${port}` and the like gets its real values instead of empty strings (T5254).
- Re-dispatch never starts a waiting task, a parked subagent, a task with a delegation out, or a reopened task's
  verify brief (T1243, T4964, T1120, T665); continuations and spawns for one task exclude each other (T464); a done
  or dropped task keeps no "waiting on" (T4926).
- Landing no longer counts a handback as a pass and settles returned verifies and rail handoffs (T5155, T4951).
- Job results that say nothing new no longer wake the user as `[needs you]` (T4935, T4998).
- Fleet URLs never carry a password, malformed URLs included; jawans are refused `fleet say` and `fleet start`
  before any ssh (T1005).
- A worker's alert larger than the inbox limit is forwarded cut to size instead of refused; tool result details are
  redacted (T704).
- `bin/toli commit --merge <sha> --resolved -- <paths>` records a file deleted while resolving a `git merge` as
  deleted (T4992). A file the merged ref adds or changes cleanly that you deleted in the working tree landed with the
  ref's copy, as if never named; now it is absent from the merge commit, as with `git rm`. Conflicted paths deleted
  to resolve a modify/delete or delete/modify conflict were already recorded as deleted; a named path absent
  everywhere is still refused.
- `bin/toli delegate --project <p>` no longer sends a credential in the project's git URL to the peer (T5008). A URL
  registered as `https://<user>:<token>@host/...` went whole and landed in the receiving task's notes; now the
  delegator drops an http(s) URL's userinfo and any other scheme's password, and the receiver does the same to what
  an older delegator sends. ssh and scp-style URLs keep their user (docs/sardars.md).
- Peer questions for the user no longer pile up as duplicate holds (T5041). A question on the subject of an open
  hold (the same words from any machine, or the same ticket key such as `GOPRO-668`, from the same peer or another)
  joins that hold as a note instead of opening another; a message that leads with `FYI`, or a `--for-user` message
  that asks no question, is never held; and one `task answer` sends the answer to every machine that asked it, by
  `talk` to a peer, so no second manual `talk` is needed (docs/sardars.md "Questions for the user").
- `bin/toli doctor` no longer calls a firewall-blocked peer listener fine (T5045). It said `running` while the macOS
  firewall dropped every inbound connection, so replies queued for days. Now it connects to the running listener on
  each of its own non-loopback addresses and, on macOS, asks the application firewall about the Bun it runs: an
  address that refuses, or a firewall blocking bun or all incoming connections, is a `peer-inbound` warning
  (`inbound unreachable, probably a firewall`) with the macOS or Linux fix (docs/peers.md "The listener").
- A peer that cannot be reached now says why in words (T5042). `peer add`, `peer ping` and `peer list` turn errors
  such as `socket disconnected before secure TLS connection` or `unknown certificate verification error` into a cause
  (an older toli there, a changed certificate or fingerprint, a host asleep or off the VPN, a blocked port, or a pin
  that needs pairing again) and the next step; `--verbose` adds the raw error. `peer list` shows each active peer as
  `reachable`, `degraded`, `unreachable` or `unknown`, with when it was last seen, instead of only `active`, and
  `peer ask <peer> status` names the peer's open tasks with their titles (at most 10, secrets masked) (docs/peers.md
  "Plain causes").

## v0.8.0 - 2026-12-03

### Added

- A fleet heartbeat over the paired-peer HTTPS channel, with no ssh (docs/peers.md "Heartbeat"): every minute tick
  pings each paired peer (`POST /v1/ping`, signed like every peer request) and the pong carries its version, load and
  the peers it saw up. Each round updates `state/fleet/connectivity.json`: per peer `up`, `degraded` or `down`, since
  when, last seen, round-trip time, missed rounds and the last error, classed so a live host whose toli is down
  (connection refused, reset, TLS) reads apart from a network or host that is down (timeout, no route).
  `bin/toli fleet connectivity` prints the table and `bin/toli peer ping` runs a round now. `fleet status`, `fleet
queues`, `fleet check`, `pick`, `delegate` and the digest no longer probe a paired peer the heartbeat found down,
  over HTTPS or ssh, and say what the heartbeat saw. A machine whose toli listener was down had been reported
  unreachable for hours with nothing to tell it from a host that was off.
- `bin/toli workspace prune` deletes this machine's landed local branches too (docs/projects.md "Workspace
  strategy"): toli's task branches and the machine's own `<project>/<machine>/…` work branches whose tip is on origin's
  main or working branch, or whose every commit has an equivalent patch there, each saved first as a bundle under
  `data/projects/<p>/branch-bundles/`. Never a checked-out branch, a live task's, or one with commits origin lacks.
  `--dry-run` shows what would go, and the tick runs the prune every 6 hours (`logs/workspace-prune.log`), so finished
  branches stop piling up and stop counting as unpushed work (T4579).

- `bin/toli commit --branch <b>` commits onto an existing local branch the checkout is not on, from a private index
  that leaves the checkout's HEAD, index and working tree alone (every guard and hook still runs), and
  `bin/toli push <p> --sha <commit> --to <b>` pushes one named commit to one origin branch from any checkout, with the
  same word, gates and push log (docs/projects.md "Committing on another branch", T4750).
- `bin/toli commit --branch <new> --from <base>` offers a change from a shared same-branch clone as its own new branch
  cut from `<base>` (`origin/main`, say) without switching the clone. From a task's workspace, one task per branch:
  `--branch` naming another branch than the task's is refused (T4638).
- `bin/toli workspace prepare T<n> --rebase-to <branch> --new-branch --drop-commits` starts a later round on a fresh
  task branch at `<branch>` with none of the task's earlier commits, keeping the old branch.
- `bin/toli claim check <KEY>...` answers per key whether an open task on any machine or a release ledger already
  holds it (exit 2 when one is taken); it replaces `ledger check`.
- `bin/toli project set <p> --build-memory <MB>|none` declares the memory one build of the project needs: a build
  slot gets at least that when the machine can hold it and is refused before it starts otherwise, and `pick` and
  `delegate` pass over machines that cannot fit it (T4699).
- A daily inbox byte quota per paired peer (`peer.inboxBytesPerDay`, default 200 MB): the message that would cross it
  is refused with a reason naming the quota, and the lead gets one alert per peer per day.
- `bin/toli pr status` and `pr list` show the PR author (T4745).
- `bin/toli task alive` tells a loop whether a task's owner is still running; a native subagent that ended with its
  task still active is dispatched again after the stale minutes (T4282).
- A `task wait --on` naming another machine that holds no open delegation of the task shows as a stale wait in the
  digest's Next block and `fleet check` (T578).

### Fixed

- A scheduled headless run whose agent exits 0 without `bin/toli job finish` now records its final message as the
  result, leading the file so the wake shows the verdict, with the captured output kept after it: `ok` when it states
  a verdict the job's prompt asks the first line for, else the new status `unfinished` (docs/jobs.md). The wake no
  longer marks `Nothing needs your decision.` or `**Needs <you>:** nothing.` as `[needs you]`, and the job prompt
  says plainly that a run is recorded only through `bin/toli job finish` (T4714).

- A release catch-up no longer merges into a checkout while a `bin/toli push` or a gate (`bin/toli gate run`,
  `push --gate`) runs in it: each holds its checkout (`state/checkout-holds/<pid>.json`) from before its gates,
  pre-push hook or recipe start until it ends, so the scan and `catch-up merge` say
  `held (bin/toli push pid <n> of <b> works in it)` (or `bin/toli gate pid ...`) and try again next scan, and a second
  push of that checkout is refused meanwhile. A record whose pid the system has since given to another process holds
  nothing. A catch-up had merged a release into a branch whose 6-hour pre-push hook was testing it, since a running
  push left no record anywhere (T4675, T4680).

- After `bin/toli peer remove <name>`, a machine with a new key under that name (new hardware, a reinstall) pairs
  again with `peer add`, on either side; the removed pin had kept refusing it as "not the one pinned here", so the
  revoked record had to be deleted from `config/peers.json` by hand. The removed key itself is still never pinned
  again on first contact (T4555).

- An inbox item delivered over ssh (pushed or pulled) now carries
  `- via: ssh <name> (unverified: no peer key checked)` and is fenced and marked `[peer]` in the wake like a peer's,
  instead of reading as a plain item that a lead took for the peer key pinned for that name (a reinstalled machine's
  ssh messages looked like the old key's, T4555).

- `bin/toli lead install` and `schedule install` warn when `OMP_AUTH_BROKER_URL` is set but omp has no broker token
  here (no `OMP_AUTH_BROKER_TOKEN`, no `~/.omp/auth-broker.token`), naming the file to copy: a new machine set up
  without it had every headless omp fail with "no bearer token". docs/peers.md "A replaced machine" lists the steps
  (T4555).

- Two `bin/toli delegate` runs started in the same millisecond no longer share a delegation id: the second overwrote
  the first's queued copy, the target made one task for both and both runs printed its id, so one delegation was lost
  (T4054). Each run's id now ends in its process id, and a receiver takes an id it already holds as the same
  delegation only when it carries the same work.

- `bin/toli delegate` to a target that does not take the delegation now prints
  `queued for <machine> (<id>), not delivered yet: <why>` and nothing on stderr: a target that gave no answer within
  the few seconds had printed `<machine> gave no answer within 5 s (unreachable: ...)` as a warning beside the queued
  line, so a lead took the delegation as failed and sent the same work to two more machines, and the queued copies
  made three tasks. The same delegation is now refused for another machine while a copy waits in the outbox
  (`--force` sends it anyway), and other work for the same `--for` task warns naming the queued copy. The placement
  checks ask the target alone first and the rest of the fleet after it: asked side by side with 27 machines, a loaded
  lead read a target's half-second answer after 4-5 s and reported it unanswered (docs/sardars.md, T4596).

- `bin/toli workspace prepare` (and `spawn --task`) starts a task branch or worktree from the project's working branch
  as this clone has it when it is at or ahead of origin's copy, so a catch-up merged here and not pushed yet is no
  longer left out; origin's copy only when the local branch is missing or strictly behind it, and the local branch
  with a warning naming both shas when the two have diverged. A project with no `--branch` or `--base-branch` starts
  tasks from the branch its clone is checked out on (unless that is a task's own branch) instead of origin's default
  branch (docs/projects.md "Workspace strategy", T768).

- `bin/toli push --task` (and `pr create`/`pr status --task` without `--head`) acts on the branch the work is on when
  the task worktree stays on its task branch while the project's own name for the work sits at the same commit
  (`git branch wf/<key>` beside it), and says so with the flag that sends the task branch instead; it had pushed the
  task branch's name. Two or more such branches are refused, each named with `--head` (docs/delivery.md, T4221).

- `bin/toli push` no longer refuses a task's push in the clone while a release train that tagged goes on with its
  post-tag steps: a task's record of the shared clone holds it only while the clone is on the branch it records, so
  switching the clone off it hands it back, and a new jawan on the task drops an earlier run's same-branch record the
  clone has left (docs/projects.md, T4046).

- toli's cargo shim no longer loops through a wrapper that calls it back (T467). A throwaway `cargo` wrapper first on
  PATH that exec'd `bin/shims/cargo` became the shim's "real" cargo, so `cargo build` looped shim -> `build-slot` ->
  wrapper -> shim, spawning processes for an hour at load 511 with 15 of 15 GB RAM used, and rustc never ran. The shim
  now drops `CARGO` from what it hands on (a real cargo sets it for everything it starts) and records where it handed
  the command; an entry that comes back to the same cargo from the process it handed it to, or the fifth entry with no
  cargo run in between, stops with `toli: cargo shim loop: <wrapper> calls toli's cargo shim back` and the chain of
  cargos it chose. Normal use is unchanged.

- The disk keeper now frees space inside a cargo target a live build holds: whole build units that nothing has read
  or written since before the oldest live build there started, nor for `capacity.diskLiveSweepMinutes` (default a
  day), are quarantined, checked again and deleted, never anything a process holds open. A release gate had held a
  target of hundreds of GB for days that the keeper could not trim (T4757). It also no longer reruns `go clean -cache`
  when that freed nothing (T4748), keeps the Go build cache while a build slot, gate or jawan in a Go project is live
  (T1424), sees cargo-target Docker volumes (T879), places a build tool with an unreadable working folder by its
  ancestors, and deletes again a kept folder that regrew to 2 GB or more (T652).
- Scheduled job runs can no longer answer a held question or act on a held task: a job's headless run refuses
  `task answer`, `task add`/`start` naming a held task, and spawning anything but scout work; its prompt says a
  recommended option is not an answer (T4735). Headless job runs keep a Mac awake while they run, and a timed-out run
  is retried once at once.
- A job result forwarded to the coordinator and the weekly prune dry-run report stay under the peer inbox body limit:
  a longer result is cut with a line naming the full result file on the worker, and the report posts counts and the
  first items with the full list saved in `state/prune-dry-run.txt` (T4813, T4803). Both had been refused, so the
  coordinator never saw them.
- A heavy step waiting for its build slot prints `toli: still waiting for a heavy-build slot (N busy)` on its own
  output, so a hook's idle watchdog no longer kills it, and `push --tag` takes no heavy-build slot for a tag that sends
  no new commits.
- Options a command does not declare are refused as unknown instead of being ignored (T4737).
- `bin/toli commit` runs pre-commit hooks in a tree beside its scratch git directory, so pre-commit.com hooks no longer
  refuse it, and `commit --merge` refuses hidden edits to adopted merged paths (T4666).
- In a project with a declared build check, `bin/toli commit` refuses a tree the check failed on whatever an earlier
  pass covered, and checks merge commits (`--merge`) the same way on the merged files: start the merge in the checkout,
  resolve it, run `bin/toli project check <p>`, then commit (docs/projects.md "Build check").
- A bare `bin/toli lead full` prints the status and changes nothing; marking a machine full needs `--reason`, and the
  setter is recorded and shown.
- `resources` and `fleet status` count scheduled-job runs as jobs, not jawans, and count native subagent jawans, so a
  busy machine no longer reads idle and an idle one no longer reads full.
- A build slot's Node heap setting never shrinks a project's own larger one (T4710), and toli's inherited slot share
  is recomputed (T4413).
- Smaller fixes: the lead logs and retries a lead-lock timeout instead of crashing (T4670); a gate record write
  survives a full disk and retries (T881); a running gate whose callers are gone runs to its end (T4418); the runtime
  keeps snapshots live processes run from (T4629); `fleet say`/`start` never type into a pane whose harness exited
  (T4600); the wake reads only undelivered items (T4619); `lead status` names an interactive lead pausing headless
  turns (T4729); redaction masks more key shapes and search hits in omp's log (T4647, T3925); toli's Node preload and
  Bun types stay out of nested projects' module resolution (T572).

## v0.7.6 - 2026-12-01

### Added

- A maintenance STOP that survives reboots: `bin/toli lead full --stop --reason "<why>" --by <who>` marks the machine
  full until `bin/toli lead full --clear` with who set it. While it holds, the lead guidance (interactive turns, the
  Claude Code session start, headless turns) and the digest header name the STOP, since when, who set it and why, and
  say to start, resume and dispatch nothing until the clear; the digest's Next block suggests no dispatch; `spawn`
  and `resume` refuse, queued runs stay queued, `job due` lists nothing and no scheduled job starts. A plain
  `lead full` or `task handback --full` never replaces it (docs/sardars.md, T913).

- Release ledgers (T3887, docs/fleet.md "Release ledgers"): a release rail records the tickets on its release line
  with `bin/toli ledger add <project> <KEY>... --state built|bundled|verified|released [--release <r>] [--task <id>]`
  (`data/ledger.json`; `remove`, `list [--fleet]`). The ledger travels with the queue (`queue.ledger` in
  `resources --json`), and `pick --title/--brief` and `delegate` on every machine refuse a ticket key in any machine's
  ledger, verify work only once the key is verified or released (`--force` places it anyway). A work finder asks
  `bin/toli ledger check <KEY>...` (exit 2 for a ledgered key) before writing a brief. A ticket already in a release had
  been built a second time on another machine because only open tasks were compared.

- omp's auth broker going down no longer burns runs (T3820, docs/sardars.md "Auth broker down"): an omp that stops at
  startup with `Auth broker at <host:port> unreachable` is classed broker-down in headless lead turns, scheduled job
  runs and `bin/toli spawn` runs, is not counted as a turn, result or failed run, and is retried after one shared
  backoff per machine (30 seconds, doubling, at most 10 minutes; `state/broker-down.json`). The tick posts one
  `broker down on <machine>` inbox item per outage, forwarded to the coordinator. A lead service had retried a failed
  turn every 45 seconds for hours and a nightly job had failed every run.

- Scheduled job runs and headless lead turns carry one more rule (T3781): never answer, approve or say yes, by
  `bin/toli talk`, `bin/toli task answer`, `bin/toli delegate` or any other message, to a question that needs the
  user's word (a push, merge, PR or release without a standing grant, anything destructive or that discards
  uncommitted work, secrets, peer pairing or permissions), nor take such a step on another run's or another machine's
  lead's yes. A job puts it in its result; a lead turn holds it in the Needs-you queue. A scheduled run had said yes to
  another machine's held question about resetting uncommitted files.

- Jawan output is redacted before it is written (docs/redaction.md, T3476): secret-shaped values in what a jawan prints
  become `<redacted:rule>` (private key blocks, `Authorization` and bearer tokens, cookies, AWS, GitHub, GitLab, Slack
  and Discord webhook, Stripe, Google, npm, Atlassian, SendGrid, Hugging Face, Azure and `sk-` keys, JWTs,
  `scheme://user:password@host` passwords, `--password <value>` flags, `curl -u user:pw`, `mysql -pPW`,
  `docker login` passwords, `.netrc` passwords, and the value of any JSON, YAML or env field named password, pass, pwd,
  secret, secret key, signing key, token, api key, access key, private key, credential, authorization, cookie or auth,
  with or without a digit in the value; the key stays). Prose (`the password field`), code (`getToken(`), status words
  and the token counters of an LLM log (`input_tokens`, `cache_read_input_tokens`, `max_tokens`) stay readable.
  `bin/toli spawn` runs its harness under `src/jawans/redact-run.ts`, which masks stdout and stderr on the way into
  `output.log` and keeps the harness's exit code or signal, and a run still outlives a dead supervisor; `bin/toli exec`
  masks the log and what its caller receives; the report tail, inbox items (`addInboxItem`, `inbox add`, peer
  deliveries), `talk` words and delegation reports are masked when written. A secret split across two writes, or a
  private key block spanning several, is caught: an incomplete trailing line is held until it ends. Ordinary output
  stays byte for byte, and several MB of log text take well under a second. The optional machine-local
  `config/redact.json` adds named regex rules and names the secrets dirs (default `~/.config/toli-secrets/`) whose
  file values, like the credential values of toli's own `.env*` files, are masked wherever they appear (`file-value`,
  `env-value`), but only the values that look like secrets (12 characters or more, mixed character classes or high
  entropy; not an email, a URL, a path, a host name or a plain role name); an unreadable secrets folder is skipped and
  named by `doctor`. omp's own session log gets a command's output (`bash`, `eval`, `debug`, `ssh`) masked through
  omp's supported `tool_result` hook: from `.omp/extensions/toli.ts` in toli's folder, and for a jawan working in
  another project's folder through `-e src/harness/redact-extension.ts`, a redaction-only extension `bin/toli spawn`
  now passes omp. Not covered: secrets in files a jawan writes, bare values with no key name beside them, sessions of
  jawans not started through toli, omp's raw `N.bash.log` and `N.eval.log` files until `scrub --apply` runs, a file
  `read`, and shapes no rule knows.
- `bin/toli scrub [--since <date>] [--apply]` finds the secrets already in jawan run logs and session files (each
  run's `output.log`, the session dir its record names with omp's raw `N.bash.log`, `N.eval.log` and `local/N.log`
  files, toli's job and lead session dirs, `logs/*.log`) with the rules new output gets. **It is opt-in: it is a dry
  run, printing only paths and counts, unless `--apply` is given.** `--apply` keeps each original as
  `<file>.pre-scrub` (mode 0600, never over an existing backup; docs/redaction.md says how to restore and delete
  them) and replaces the file atomically with its mode and times kept. It touches nothing outside toli's root and those
  session dirs, follows no symlink, and never rewrites a file another process holds open (running services' logs, a
  running job's session log), a run, job or lead turn still active, or a file that changed while it was read: it says
  which it skipped, and a file it cannot read or write is reported as `failed` (exit 1) without stopping the rest.
  `bin/toli doctor` has a `redaction` line that warns, newest logs first and within its time limit, with paths and
  counts, when the last week's logs hold unredacted secret-shaped values (docs/redaction.md, T3476).
- `toli` is a built-in project on every machine: `bin/toli task add toli "<title>"`, `job add --project toli`,
  `spawn --project toli` and `project path toli` work with no `project add`, and a toli task's jawan works in place in
  the toli checkout. Nothing is written to the registry, so a project registered as `toli` takes the name's place and a
  checkout registered under another name keeps working (docs/reporting-bugs.md).
- `bin/toli issue "<title>" (--body <text> | --body-file <file>) [--dry-run]` reports a toli bug as a GitHub issue on
  yuyudhan/toli through `gh` and prints its URL; without a working `gh` it files a local `toli` task instead and says
  so. The title and body are redacted first (secrets, with the jawan-output rules above and stricter ones; URLs,
  credentialed ones included, whole; emails, paths, addresses, hosts, AWS account ids, serial numbers, and the names
  toli knows on the machine: peers and the pieces of their names, other machines' projects from `fleet status`,
  repository owners and forge hosts, `-svc` / `-api` style names; toli's own command words are never names),
  `--dry-run` prints the redacted text and files nothing, a secrets folder it cannot read does not stop it, and a report
  with nothing useful left is refused. People and their peers may report toli bugs there too (docs/reporting-bugs.md).
- `bin/toli push <p> --task T<n> --head <branch>` and `bin/toli pr create <p> --task T<n> --head <branch>` use one named
  branch when the project names branches its own way (`idx/<slug>`) instead of the task worktree's recorded one: the
  branch must carry the worktree's commits (push: be exactly its HEAD; pr create: contain it), else it is refused with
  the reason, and a worktree on another branch is told the flag to use. `pr create` and `pr status` now check every
  pull request the forge returns, after lookup and after create, to be in the project's repository and from the
  asked-for head, and refuse one that is not (a lookup that matched another repository's number was shown as this
  branch's open PR, and could have been re-titled by `--update`) (docs/delivery.md).
- `bin/toli task show <id> [--json]` prints one task whole: its line, hold (question, options, recommendation,
  blocks), answer, wait, brief, report, commit, times and every note.
- A dropped task says why: `bin/toli task drop <id> --reason "<why>" [--note "..."]` keeps the reason on the task
  (`dropReason`, cleared if it opens again) and notes it as `dropped: <why>`, so a delegator reads it in the update;
  a delegator's drop carries the reason and note to the owner it drops the work on, and `task handback` records its
  reason the same way. `bin/toli task note <id> "<note>"` adds a note to any task. The reason shows in `task show`,
  `task list` and `task list --json` (docs/sardars.md).
- `bin/toli task add --shape verify` records verify work (ship shape marked verify, as `delegate --verify` does);
  `task list` shows `verify` in the shape column and `spawn --task` runs it as `--work verify`.
- `bin/toli talk --all "<words>"` sends one message to every active paired peer's lead, each once and never to this
  machine, with one `<peer>: <result>` line each; a revoked or expired peer is skipped or named, and a failed send
  does not stop the others and is never retried in a loop (docs/sardars.md).
- Every project declares a build check, the one command that proves it builds (`bin/toli project set <p> --check
"<command>"`, e.g. `go build ./... && go vet ./... && go test ./...`, plus `docker build .` for a repo that ships an
  image), and no jawan's work lands or leaves without it passing on exactly those files. `bin/toli project check <p>`
  runs it on the checkout's files once per tree (a sealed gate pass, reused, never rerun on the same files);
  `bin/toli commit` refuses files it never passed on (a shared checkout's pass that held the committed files exactly
  plus others' edits lands with a note naming them); `bin/toli push` runs it as a gate on HEAD's tree and pushes exactly
  that commit; `bin/toli pr create` refuses a HEAD it did not pass on. A project without one still commits and pushes
  with a loud warning, and `project setup` (with a command suggested from its Go, Node or Rust files), doctor and
  digest list it. The brief and verify templates have every ship jawan and verifier run it, and the full production
  build when a change touches build files (docs/projects.md "Build check", T3299).
- `bin/toli fleet check` has a landing guard: work pushed, done, bundled or left in a clone that is not in its
  project's integration branch is offered to the rail (verify PASS on record), verified on another machine, asked for
  a PR (PR-only projects), or told to its machine once per tip, and named in the check and the hourly update once it
  sits over `oversight.landingStuckHours` (12) unlanded. Projects opt in with `project set --integration-branch`
  (plus `--rail` and `--pr-only`); `fleet check --dry-run` only reads (docs/fleet.md "Landing guard").
- The landing guard also chases pushed branches that name a task id (`scratch/T14-x`) or match `fix/*` and `wf/*`,
  names a branch's owner from the push log (`--by`/`--for`) when no task or machine segment does, and names a worktree
  holding only uncommitted files once they are `oversight.localOnlyHours` old (T3441, folding the second landing-guard
  build into the one scan).
- `bin/toli capacity set <key>=<value>... --reason "<why>"` changes `config/machine.json` `capacity` and records who
  changed what and why in `logs/capacity.log`; `capacity log` prints the last changes. The minute tick records an
  edit made to the file directly (`maxRuns 8 -> 7` with no record) as made outside toli, so no capacity change goes
  unrecorded (docs/fleet.md "Who changed the capacity").
- `bin/toli setup status` tracks three more steps: the lead service (`lead-service`, `bin/toli lead install`), this
  install's peer identity (`peer-identity`, `bin/toli peer init`) and the NetBird login (`netbird`, the user's own
  `netbird up`; optional where NetBird is not installed) (docs/setup.md).
- A project's dev-stack containers to pause or stop during heavy builds are set with
  `bin/toli project set <p> --pause-during-builds <names> --stop-during-builds <names>` (`none` clears) and shown by
  `project list`.
- A job-health sweep in `bin/toli doctor` (its `jobs` section) and `bin/toli digest` (its `job health` block):
  an active job whose next run passed more than 10 minutes ago with no run recorded is flagged overdue, naming the
  missed window, its last run and what holds it; paused jobs are listed with when they were paused (`job pause` now
  records it); and a job that will not run or went away is listed as missing with the reason (a cron that does not
  parse, a machine that is nowhere, a project not registered here, or dropped from `config/jobs.json` without
  `job remove`, which now keeps a removal record shown for a week). `bin/toli job list` shows each job's next run in
  local time with its zone, marked `(overdue)` when late; `--json` adds `nextRun` and `timeZone` (docs/jobs.md
  "Job health").

- `task add --brief <file>|-`, `delegate --brief -` and `spawn --brief -`: a brief read from stdin (or a file), byte
  for byte and never through a shell, so a brief handed over with a quoted heredoc (`--brief - <<'EOF'`) keeps its
  backticks and `$(...)` as text. `task add --brief` saves it as the task's `briefs/T<n>.md` and refuses one without
  the `TOLI_BRIEF v1` header; the usage, docs/cli.md "Tasks" and the brief template show the quoted-heredoc form
  (T681).

- `bin/toli needs --table [--batch N] [--size 5]` prints the Needs-you queue as one markdown table the lead pastes to
  the user as is: `Q#` | `Ask` | `Question` | `Project` | `Context` | `My pick`, five rows a batch numbered across
  batches (batch 2 is Q6-Q10), and a reply line. `bin/toli task answer Q<n> "<words>"` answers the task that row of
  the last table showed (kept in `state/needs-table.json`; a table over 24 hours old is refused). The contract, the
  Needs-you skills and the digest's Next action now say to paste that table and never list holds as bare ids, and a
  reply with questions still open says "N questions waiting (`needs --table`)" (docs/cli.md "Tasks", T3029).
- A worker nobody sits at never asks questions in its own session: mark it with `bin/toli init ... --attended off`
  (`attended: false` in config/machine.json; the default is unchanged). Each `task hold` or `task escalate` there
  goes to the coordinator at once, held there with its options, recommendation and what it blocks, and the answer
  (`task answer <worker>/T<n>`) resumes the task on the worker. Its lead guidance, `needs`, digest and wake tell its
  Sardar to decide what it can and send the rest to the coordinator (docs/sardars.md "Machines nobody sits at",
  T2880).
- `bin/toli workspace prepare T<n> --rebase-to <branch> --new-branch` rebuilds a finished task's own commits onto
  another base (a new nightly the old branch cannot catch up with) on a fresh `<task branch>-r<n>` branch, without a
  new task. The old branch is never moved, deleted or force-pushed; a conflict stops before anything changes, naming
  the commit and the conflicting paths (docs/projects.md "Workspace strategy", T2887).
- A machine can be marked a release rail: `bin/toli lead rail on [--project <p>]...` (`off` ends it), kept as
  `lead.rail` in `config/machine.json` and shown by `resources`, `fleet status`, `fleet queues` and `peer status`.
  `pick`, the queue balancer's offers and asks, and `delegate`'s next-machine hint give a rail no builds or
  verifies of its projects; an explicit `bin/toli delegate <rail>` still sends the work with a warning naming the
  next machine, which `--rail-ok` skips. Scout work and talk still reach it (docs/fleet.md "Release rails", T2976).
- Work no longer lies buried. The digest's Next block and the hourly `fleet check` list, one line each,
  `resume now:` for an answered task no run took up since and a hold whose answer is recorded, `re-home:` for a delegation
  whose owner was removed as a peer, left the fleet or is unheard for 2 hours, and `child closed:` for an active
  `--for` task whose delegations all closed without closing it. After its five stale lines the Next block adds
  `N more orphans (T<a>, ...)` for the other actives whose last run ended with no task update since; a task shown as
  stale is never listed as an orphan too. `bin/toli task rehome <machine>/T<n>` takes a dead owner's delegation back
  and queues its task again; `peer remove` lists the removed peer's open delegations with that command.
  `bin/toli task defer T<n> --until <date>` takes a task off the active list until a date, when it returns to the
  Needs-you queue (docs/cli.md "Tasks", docs/fleet.md "Oversight", T3108).
- `bin/toli pick` and `bin/toli delegate` run placement checks (docs/sardars.md "Placement checks"). Work another
  machine already has open (queued, active or held) with the same ticket key (such as `ABC-123` in the title or brief)
  or the same brief is not placed again: `pick --title "<t>" --brief <file>` exits 2 and `delegate` refuses, naming
  that machine and task. Both pass over or refuse a machine whose free memory is under its own `minMemAvailableMB`,
  whose free disk is under its disk emergency level, or whose branch-per-task clone of the project a live jawan holds;
  `delegate` now also refuses a target that is full or declines the project, naming the next
  machine by queue. `--force` overrides each. `resources --json` publishes what the checks read with its `queue`
  (`minMemAvailableMB`, `diskEmergencyGB`, `busyClones`, `openWork`); a machine on an older toli publishes none and
  passes those checks.
  `pick --verify` places verify work, which a verify-only machine takes.
- `task hold --owner-only`: a hold only this machine's owner answers. `needs` marks it, `--reversible` is refused with
  it, it is never raised to the coordinator, and `task answer --from <machine>` is refused for it (docs/sardars.md
  "Questions for the user").
- `bin/toli commit` (with `--task` and `--merge` too) lands on the branch a brief names: `--branch <b>` commits on
  `<b>` when the checkout is on it, the running task's own branch (the project's task-branch pattern or
  `toli/<T-id>-*`) is accepted without a flag, and so is a branch matching the release-branch globs a project declares
  with `project set --release-branches "release/*"`. It still refuses any other branch, a checkout that switched branch
  meanwhile, a detached HEAD, and `main` or the default branch unless the project's mode is `commit`, and each refusal
  names the flag to pass (docs/projects.md "Committing on another branch").

### Fixed

- Needs-you questions keep their number (T4301): each open question gets a stable `Q<n>` from a counter in
  `state/needs-numbers.json` and keeps it until answered or closed; a new hold takes the next number and an answered
  one's number is never handed to another question. `bin/toli needs --table` prints rows in number order under
  "N questions waiting, batch k of m", so batch 2 shows the next stable numbers. `bin/toli task answer Q<n>` answers
  the task holding that number; a number whose question was answered or closed is refused, naming that task, instead
  of answering whatever a new table had numbered Q<n>. `needs --table --renumber` counts from Q1 again on purpose.
  Every batch had been numbered from the queue's current order, so after answers `Q1` meant a different question.

- Headless omp under a Linux systemd tick or lead service keeps its auth broker after a reboot (T914, docs/install.md):
  `bin/toli schedule install` and `bin/toli lead install` write
  `~/.config/systemd/user/<unit>.d/70-omp-auth-broker.conf` (mode 600) from the installing shell's
  `OMP_AUTH_BROKER_URL` and optional `OMP_AUTH_BROKER_TOKEN`, before the daemon-reload; without the URL nothing is
  written and an existing drop-in stays. Uninstall removes only that drop-in. A unit reads no login profile, so its omp
  had lost the broker on every reboot.

- A pull's refusals keep each item's own reason (T831, docs/peers.md "Delivery"): `POST /v1/outbox/ack`
  cancelled every item the pulling peer refused as `<peer> refused them` and dropped the reason in each receipt. Each
  cancelled item now keeps `<peer> refused it: <reason>` (`no reason given` from an older toli that sends none), and
  the inbox note lists that reason under the item, which still names a worker's coordinator by its fleet name.

- The disk keeper no longer takes a held clone's warm cargo cache between two builds (T4023, docs/disk.md step 1): a
  held target's trim (a release train's clone, a running jawan's or gate's checkout, also the emergency pass and the
  fallback sweep) judges use by atime only, waiting for a day on relatime mounts and taking only incremental output
  where atime is never kept. Judged by mtime, which an up-to-date artifact never moves, it had deleted 304 GB of a
  release train's warm target in the two minutes between two gate runs, and the next run built cold for three hours.

- `delegate` rewrites only the sender's own task ids in a brief (T3841, docs/sardars.md "Delegation"): it sends the
  bare `T<n>` ids of its own backlog the brief names (`senderTasks`), and the receiver turns only those into
  `<sender>/T<n>`. Any other bare id stays as written, so a brief names another machine's task qualified. The receiver
  had rewritten every bare id, and a qualified one whose machine it did not know: the receiver's own T849 and a third
  machine's `<machine>/T567` had arrived as `<sender>/T849` and `<machine>/<sender>/T567`. A delegation from a
  machine that predates the list is rewritten as before.

- Build slots and jawan environments never set `RUST_TEST_THREADS` below 2 (T3920, docs/fleet.md "Heavy-build
  slots"): on a one-job share (`capacity.cargoJobs` 1, or a caller's `CARGO_BUILD_JOBS=1`) it was 1, which puts libtest
  into serial mode, printing each test's name before running it. Every process below inherits the variable, so a test
  binary a test spawned wrote its first line onto that name line, and a test waiting for that line hung. A value the
  caller set, 1 included, still stands; `NEXTEST_TEST_THREADS` and `CARGO_BUILD_JOBS` are unchanged.

- `bin/toli commit --resolved` refuses every conflict marker git writes in a conflicted path (T3898,
  docs/development.md): runs of 7 or more `<`, `>`, `=` and the diff3/zdiff3 base `|`, so the 8-long markers of a
  conflict nested in a rename/rename or rename/add merge no longer slip through. A `=` line counts only beside a `<` or
  `>` marker of its length, so a Markdown heading underlined with `=` is not refused. Every commit, plain ones included,
  now also refuses a changed file holding a whole conflict (start, separator and end markers of one length). A merge
  had committed 8-long rename/rename markers into a JSON file, caught only later by another machine's push gate.

- `bin/toli workspace prepare T<n> --same-branch` and `--reset` no longer remove a task's existing worktree (T3885):
  they refuse, naming it, while it exists, clean or dirty, and only `bin/toli workspace prune` removes a task worktree
  once its task is finished. A pin had run `git worktree remove` on a worktree holding a jawan's uncommitted fix that
  toli's own check missed; only git's dirty-tree check kept it.

- `bin/toli lead status` no longer reads as a dead lead while an interactive session works (T3881): its turn count
  and time are the service's headless turns only (`last headless turn: ... (N headless turns)`; `--json`
  `lastHeadlessTurnAt`, `lastHeadlessExit`, `headlessTurns`, renamed from `lastTurnAt`, `lastExit`, `turns`), and two
  new lines show the newest inbox or job item a lead acknowledged (`last ack:`, `lastAckAt`, from `state/acks.json`)
  and the newer of the two (`last activity:`, `lastActivityAt`). `bin/toli fleet work` adds `last acted N ago` to each
  machine's lead line. A speed review had counted 0 turns in 7 hours on a machine whose live session acked its wakes
  all along.

- A Sardar's `talk` order or chase that a worker on a toli without talk kinds (v0.7.5 and before) held for its user
  no longer leaves that worker's task waiting on nobody (T3748): when the hold is raised or reported back and only
  restates the sender's own Sardar message, the sender answers it for the worker's lead at once ("Not a question for
  the user: ..."; queued, delivered by the minute tick), once per question, so the worker's task is released as its
  lead's work. The answer grants nothing: a push, merge, release, destructive or security step in the order still
  needs the user's own word. Such workers had sat with tasks idle on dozens of these holds in a day; a worker on this
  version never holds a `- kind: sardar` message in the first place.

- An empty build-slot job file no longer blocks its slot's job pool for good: a rustc wrapper whose pid write fails
  (full disk) removes its job and compiles without one, and a job that names no pid for 2 seconds is taken over
  (docs/fleet.md, T1049). Taking a slot also frees its pool's jobs nobody holds (a dead pid, or no pid and last
  written over 5 seconds ago), so the pool starts whole (T4021): wrappers killed between the create and the pid write
  had left 3 of a slot's 4 jobs empty, and a gate compiled one crate at a time for hours.

- `bin/toli pr create` no longer opens an empty PR from whatever branch a shared clone has checked out (T1139, T3769):
  before any forge call it refuses a head that is origin's default branch, one equal to the base, and one with no
  commits the base lacks on origin, each naming the branch and saying to pass `--head <branch>` (docs/delivery.md
  "Forges, push, and pull requests").

- A Sardar's own `talk` order no longer comes back as a hold for the user (T3603): a worker on a toli without talk
  kinds held it as "<sender> asks for the user's word" and raised it, or reported it, back to the sender, where it went
  into the Needs-you queue and the wake marked it `[needs you]`. `talk` now records each message's kind in
  `state/talk-sent.jsonl`, and a raised or reported hold whose question starts with the words of a Sardar message this
  machine sent that owner is not held for the user: its inbox item ends with a `- kind: sardar` line naming
  `bin/toli task answer <machine>/T<n>` for this lead, and the compact wake does not mark it. A real question, a
  `--for-user` talk held there, and a question quoting the order inside its own words still reach the user.

- A `delegate --verify` copy of work whose `--for` task is already done or dropped no longer reopens it (T3303): the
  copy is recorded and its reports (a drop included) only add notes, so a stale verify copy dropped by its delegate
  cannot turn the delegator's done task into a dropped one. A copy whose report landed before its receipt does not
  reopen a closed task either. A plain delegation still reopens, and an active `--for` task still settles from drops.

- `bin/toli push` no longer refuses a clone because a task in `task wait` is pinned to it or a task whose agent was
  cleared still names a jawan: a task holds the clone only if it is active (or held), its subagent is live, waiting on
  nothing and not finished (its report or end written). `task start <id> --agent none` now clears the task's agent
  instead of recording an agent named `none` (docs/projects.md, docs/harnesses.md, T308).
- A long task title no longer breaks the status updates back to its delegator: each update's title is clipped to 200
  characters with an ellipsis (the task's own title travels whole), and `delegate` trims a title over 191 characters
  with an ellipsis instead of refusing it, sending the whole title as the first line of the task's note
  (docs/sardars.md).
- Heavy-build slot waiters are served strictly first come first served again when a release-priority run ends. A
  build that gave way to the run waited outside the line, so whichever waiter noticed the run end first took the free
  slot, and a later build passed one that looked again a moment later. A build that gives way now keeps its ticket,
  naming the run: the release's own builds pass it while that run lasts, and once it ends no later build passes it
  (docs/fleet.md "Release priority", T2321).
- `bin/toli commit|push|pr --task T<n>` follow a task branch re-cut in its workspace (`git switch -c <name>`, the
  old branch deleted after), as they already followed a rename: they act on the branch the workspace is on, record it
  on the task and say so on stderr. They follow it only when it carries the old branch's commits (merged or
  cherry-picked) and shares history with the base; a detached HEAD, a second branch beside the recorded one, the base
  or working branch, another task's or worktree's branch, or a cut that drops the task's commits is still refused,
  now with the reason. `commit --branch`, `push --task` and `pr create --task` (with or without `--head`) all resolve
  the task's branch through that one path, so a renamed worktree branch is what they send unless `--head` says
  otherwise (docs/projects.md "Workspace strategy", T924).
- `bin/toli build-slot -- <command>` handing the command a project's `.env.development` (or `.env.local`,
  `.env.<NODE_ENV>`) is fixed, and now held by tests and a guard (T204, T3424): the launcher and every Bun toli starts
  already run with `--no-env-file`; new tests plant every name Bun auto-loads and run under each `NODE_ENV` through
  the launcher, the gate runner, the supervisor and the login-shell capture, and the `bun-env-file` guard now also
  fails when `bin/toli`'s launcher line drops the flag. A tick or lead service installed before the flag keeps loading
  toli's own `.env` until `bin/toli schedule install` and `bin/toli lead install` rewrite it.
- `bin/toli schedule status`, `bin/toli lead status` and `bin/toli doctor` now warn, naming `bin/toli schedule install`
  or `bin/toli lead install`, when the installed tick or lead unit (launchd plist, systemd unit or crontab line) runs
  bun without `--no-env-file` right before the toli bin, as units from v0.7.5 and earlier do; nothing warns when no
  unit is installed or all carry the flag. `bin/toli upgrade` already installed both units again when they exist; it
  now also says which of them were stale (T3303).
- A commit hook (`bin/toli commit`'s pre-commit and commit-msg) or a `local/hooks/` script stopped at its time limit
  no longer leaves what it started running: only the hook itself was killed, so a `cargo test` under it kept its
  compilers (and the heavy-build slot its `bin/toli build-slot` held) busy, orphaned. The hook now runs in a process
  group of its own, and the stop takes the whole group and every process it started (SIGTERM, SIGKILL after 10 s),
  returning only once none is left; Ctrl-C or a closed terminal stops it the same way. The refusal, and a gate's
  stall or runaway reason, say the whole process group was stopped (docs/projects.md "Git hooks").
- A queue of long messages to a paired peer no longer stalls: a flush filled each request with up to 50 envelopes
  whatever their size, and with messages up to 64 KB a backlog went over the listener's 512 KiB request limit, was
  refused whole every time, and nothing behind it was ever sent. A flush now fills a request with at most 400 KiB
  (docs/peers.md "Delivery").
- `bin/toli pr create` no longer re-titles or edits an existing pull request when the checkout is on another branch
  than the one meant: it refuses, naming the open pull request's URL and head, when one is already open from that
  head (GitHub, GitLab and Bitbucket), and edits it only with `--update`, which says so. `--head <branch>` opens the
  pull request from the named branch whatever the checkout has checked out; a branch that exists neither locally nor
  on origin is refused (docs/delivery.md "Forges, push, and pull requests").
- An interactive lead (Sardar) can no longer sit in a blocking `wait` while its wakes pile up: the wakes its omp
  extension takes during a tool call queue behind it, so a lead waiting on its jawans read no inbox until the wait
  returned. The lead guard now refuses the lead's `wait` and tells it to end its turn, so each result starts the next
  one. The extension records what the session is doing (`state/lead/activity/<pid>.json`), and a session stuck while
  wakes arrive (inside a tool call, or at its prompt with no turn started) for `lead.silentSessionMinutes` counts as
  silent: `lead status`, the coordinator's "Sardar on <machine> silent N min" alert and doctor's `lead-session` check
  name that cause with the unread count and the oldest one's age (docs/sardars.md).
- A delegated task its delegator already answered or dropped is no longer raised again on the owner. The tick's
  re-dispatch leaves a task answered after its jawan stopped to its lead instead of holding it with the same question
  each time the answer's grace ran out, and the delegator's `task drop` now reaches every owner still working on the
  work (as an answer item, once by its id), which drops its task and closes its hold; a forwarder dropping its own
  copy sends nothing (docs/sardars.md "Results and questions go back", docs/fleet.md "Oversight", T899).
- `bin/toli build-slot` (and the cargo and bun shims that go through it) no longer hands a project's `.env` variables
  to the command it wraps: Bun loaded the `.env` files of the directory toli started in, so a build or test run from
  a checkout got that project's ports and keys, and a test that expects them unset failed only under the slot.
  bin/toli now runs Bun with `--no-env-file`.
- A jawan's result no longer carries omp's `Warning: MCP server "<name>" failed to connect` lines for servers the run
  did not use; the run's log keeps them.

- A fresh install without bun no longer dead-ends at `bun not found`: `bin/toli` prints the one-line bun install
  (`curl -fsSL https://bun.sh/install | bash`) and the next commands, and `bin/toli setup status [--json]` answers
  without bun with installing bun as setup's first step (`bin/no-bun`, docs/setup.md "Before bun", T681).

- `bin/toli commit --merge` no longer commits the branch tip's old copy of files only the merged ref changed. With no
  `git merge` in progress the checkout still holds the tip's copies, so naming such a file (one by one, or a folder
  holding it, with `--resolved`) staged that copy over the merge result with no conflict reported, and the secrets
  scan read the branch's `.gitleaksignore` instead of the merged one. Such a path now keeps the merge result, is
  checked out after the commit and is printed after the sha; before writing a merge commit, toli runs `git merge-tree`
  again and refuses, naming the paths, when the tree differs from it anywhere not conflicted, named or patched, or
  keeps the tip's copy of a path the merge changed cleanly (docs/development.md, T309).

- `bin/toli doctor` no longer says OK while the lead service or the tick is down: it fails when the lead service is
  installed but not running (`launchctl print` state and last exit code; `systemctl --user show` ActiveState,
  SubState, Result, ExecMainStatus), and when the last tick started more than `tick.staleMinutes` ago (new
  config/machine.json setting, default 10; each tick now records its start in `state/tick-last.json`). Exit 126 is
  named as macOS folder protection with the Full Disk Access fix. The end of `bin/toli upgrade` and `bin/toli setup
status` print the same checks as warnings; a machine with no lead service or tick installed gets no alarm
  (docs/sardars.md, docs/jobs.md, T931).

- A `.env` no longer leaks into the commands toli's own Bun processes run: the jawan supervisor, the gate runner, the
  detached holders and keepers, the scheduled tick and lead service and one-off probes all start Bun with
  `--no-env-file`, so toli's root `.env` (forge credentials) and a project's no longer reach jawans, gate recipes or
  builds. Toli still reads its Bitbucket credentials from that file itself. Run `bin/toli schedule install` and
  `bin/toli lead install` once to rewrite an installed tick and lead service (docs/development.md, T695).

- A native subagent no longer holds its checkout against `bin/toli push` and the release catch-up after it
  finished: it stops holding the moment its harness reports its end or it writes its task report
  (`data/projects/<p>/reports/T<n>.md`). Before, a finished one held the clone until the grace minutes ran out, and
  for good while the lead session that recorded it stayed open. Only a subagent with no finish signal at all still
  holds on the grace minutes (docs/projects.md "Git hooks").

- `bun test` no longer queues for a heavy-build slot. toli's bun shim sent it through `bin/toli build-slot`, so a
  TypeScript test run waited behind other projects' cargo builds though only cargo/Rust builds take the slot; the shim
  is gone and every bun command runs straight away (docs/fleet.md "Heavy-build slots", T3216).
- A worker's job results and alerts reach a coordinator that is a paired peer over its HTTPS link, as `talk` does,
  instead of sitting in the outbox while ssh to `coordinator.ssh` fails (a coordinator that takes no inbound ssh never
  got them). Ssh stays the fallback `peer.sshFallback` allows; `outbox list`, the digest and the waiting alerts name
  the coordinator, and `doctor`'s `outbox` line warns once an item for an HTTPS peer waits over an hour (T3233).
- Vitest and Jest runs (and the tsc beside them) no longer queue for a heavy-build slot: toli's Node preload's
  `build-slot --runner` now returns at once without a slot, as only cargo/Rust builds take one. A verifier had to clear
  `NODE_OPTIONS` to get past it (docs/fleet.md "Heavy-build slots", T3257).
- A Node process that registers a `module.register` hook (Tailwind's `@tailwindcss/node`, so `vite build` with
  `@tailwindcss/vite`) no longer dies on Node 22 with `ERR_METHOD_NOT_IMPLEMENTED` resolveSync: NODE_OPTIONS loads
  toli's Node preload into that hooks worker too, and the preload's runner-API hook now registers only on the main
  thread (T558).
- A cargo in a heavy-build slot whose lock file lost its holder record (a full disk) no longer deadlocks: its rustc
  wrapper's `build-slot --cargo`, and a nested `build-slot --`, saw no busy slot naming its marker or an ancestor and
  queued behind the slot its own parent held, forever on a one-slot worker. A held slot without a record now encloses
  a process whose `TOLI_BUILD_SLOT` names it and whose ancestors include the holder its marker names (T3257).
- A Sardar's status chase or order sent with `talk` ("hub rail chase 08:15Z: ... status? ... Reply 1-3 lines.",
  "re-dispatch T957 or close it. Reply 1 line. Decided by hub Sardar.") is no longer held on the receiving machine as
  "<peer> asks for the user's word", landing in the user's Needs-you queue for the sender to answer. Every `talk` now
  carries a `- kind:` line: `sardar` by default, for the receiving lead to answer or do, never held for the user (a
  hold is refused with a hint on arrival, and `talk` warns when such words read like a question for him), or
  `user-question` with the new `talk --for-user`, the only kind held for his word and the only one the compact wake
  marks `[needs you]`. A message from a toli before kinds is still read by its words, where an order "Decided by
  <machine> Sardar" and `Reply 1-3 lines` no longer ask either. The headless lead's rules and AGENTS.md say the same
  (docs/sardars.md "Questions for the user", T3171).
- A gate no longer runs the disk to 0. `gate run`, `push --gate` and the pre-push hook, before starting a gate (not
  one that passed or runs already), run the disk keeper when free disk is under the floor, and refuse while it is
  still under, naming the free disk, the floor, what the keeper freed and the build folders it left in use. Between
  builds the keeper now trims the `target/` of a checkout a jawan, subagent, gate or process holds: its stale
  artifacts and its incremental output go once cargo's locks show no live build in it, never the whole target
  (docs/disk.md "Before a gate" and step 1, T3133).
- A file written into `data/inbox/` by hand under a name without a stamp (not `<stamp>-<from>.md`, as `inbox add`
  names it) no longer stays unread and re-wakes forever: it is listed from `unknown` with its modification time as its
  stamp, wakes once and is covered by `inbox ack`. A watermark in state/acks.json that is not a stamp (left by such a
  file, hiding every later item) is ignored and never recorded again, so a poisoned file heals itself (T2921).
- Delegated work keeps one live copy across the fleet when it is re-placed: `delegate --for` on a box no longer
  forwards work it handed back or dropped, since its delegator alone places it again, and the delegator's own
  re-place is refused while a copy forwarded on is still open. Both are refused before anything is sent
  (`not sent: ...`), ending the duplicate copies of a readiness reshuffle (docs/sardars.md "One owner per task",
  T2878).
- A gate doing a heavy step its recent passes skipped is no longer stopped as `runaway`: the runaway estimate is the
  longest of the recipe's last 10 passes, not the median of its last 5, so a run is measured against a recent pass
  that did the same heavy work (docs/delivery.md "Gates: long checks run once per tree", T2910; originally a Linux
  worker's saved patch, reviewed and landed by another worker as T146).
- A lead service restart (`bin/toli lead install`, so `bin/toli upgrade`) no longer kills a headless turn mid-way and
  the native jawans it runs: the install records a restart request so no new turn starts, then under systemd the loop
  exits after the running turn and under launchd the install waits the turn out (at most 30 minutes) before reloading.
  Re-dispatching a task whose worktree its jawan left on a branch naming the task (`<branch>-r2`) records that branch,
  and a clean detached HEAD a ref holds is switched back, instead of "re-dispatch impossible" (docs/sardars.md,
  docs/projects.md, T2909).
- `bin/toli project add` and `project ensure` clone an https://bitbucket.org URL on a box with no Bitbucket ssh key
  or git login: with no bitbucket.org login in git's credential helper, the clone authenticates with
  `BITBUCKET_API_TOKEN` (environment, else `.env`) through a credential helper scoped to bitbucket.org for that one
  `git clone`, never in argv, the URL, the clone's config or a credential store. ssh URLs and other hosts are
  unchanged (docs/delivery.md, T2889).
- A peer Sardar's instruction or status question ending `Reply 1 line` (`Reply 2 lines`, `1-line`, `1 word`,
  `1 sentence`, `1 paragraph`) is no longer filed as a Needs-you hold "<peer> asks for the user's word": it asks for a
  short answer, not a pick of option 1, so the receiving lead acts on it or answers with `talk`. `Reply 2`,
  `Reply 1 to release, 2 to wait`, `Reply yes` and `<name>'s word needed` still hold (docs/sardars.md "Questions for
  the user", T2928; originally a Linux worker's saved patch, landed here).
- `bin/toli push-log add <project> --branch refs/tags/<name>` records a raw tag push, annotated or lightweight, as
  `push --tag` logs one (old none, new the object origin's tag holds) instead of refusing it with "origin's
  refs/tags/<name> does not exist": origin's tag must peel to the local tag's commit (or the one `--new` names). Branch
  rows are unchanged (docs/cli.md, T2941; originally a Linux worker's saved patch, landed here).
- A `gate run` inside a heavy-build slot (`bin/toli build-slot -- just check`) that attaches to a gate of the same
  tree still waiting in line no longer stalls: the caller only waits on the gate, so the gate runs in the caller's
  slot instead of waiting a minute and then taking a second slot beside it. The slot counts only while its holder
  still holds it and runs above the caller, so a copied marker never skips the line. A build waiting for a slot now
  names the builds holding them (`waiting for a heavy-build slot (1 busy), held by slot 1 (pid P in /dir)`), so a
  waiter behind a long check is not taken for a deadlock (docs/fleet.md "Heavy-build slots", T2948).
- A heavy-build slot holder (`bin/toli build-slot --hold <pid>`) for a process already inside a slot no longer queues
  behind the slot its own ancestor holds, which on a one-slot machine never ended: it holds nothing and returns at
  once, the process running in the slot it is in. `build-slot --hold`, `--cargo` and `--runner` given a command after
  `--` are refused with a usage error instead of exiting 0 without running it (docs/fleet.md "Heavy-build slots",
  T558; originally a Linux worker's saved patch, landed here).
- A Node script that starts Vitest or Jest through their APIs (`vitest/node`, `jest`, `jest-cli`, `@jest/core`) now
  takes a heavy-build slot like the runners' CLIs, instead of running its suite beside the busy slots: toli's Node
  preload takes the slot as the API first loads, on Node 22.15+ and 23.5+ (docs/fleet.md "Heavy-build slots", T558).
- A re-introduction that changes nothing on a pin (a roster push or `peer introduce --sync` renewing its expiry) no
  longer posts an `introduced <peer>: upgraded`/`renewed` inbox item that wakes the lead; it is logged in
  `logs/peer.log` only. A certificate that pins, rotates or revokes a key, or fills a pin's certificate, addresses
  or owner, still posts one (docs/peers.md "Security", T392).
- A peer listener running another toli version than the installed code (started from a snapshot since pruned, or from
  the working tree on a checkout whose installed snapshot is another version) is now replaced by the lead service
  after `upgrade`, beside the replaced-runtime and upgraded-under-it cases, and `doctor` and `fleet check` warn
  `still runs toli <running> (<installed> is installed)` (docs/peers.md "The listener", T392).
- A cargo that bypassed toli's cargo shim no longer says `waiting for a heavy-build slot` for the slot its own holder
  has just taken: the holder writes that it holds the slot only after pausing the stacks, and a waiter that looked in
  between, as on a loaded machine, counted that slot as busy. The holder's pid now sits in the cargo's claim file, so
  the waiter tells the slot apart.
- Tests that failed only on a loaded machine pass there, still checking the same behaviour: build-slot tests on the
  real process table count only the builds below their own test process as outside the slots (another test run's
  compilers took their slots, `TOLI_OUTSIDE_BUILDS_UNDER`); the peer probe test reads the client's bytes so the
  client's close reaches it and counts writes instead of seconds; a stall's wall-clock bound applies to the time
  beyond the same run without the stall; and the peer-queue, delegate-resend, landing, lead-stall, placement, pr,
  task-head and unit-flag tests set their own limit instead of Bun's 5 s default (docs/development.md "Tests on a
  loaded machine").

### Changed

- `bin/toli workspace prune` names why each worktree went or stayed, and keeps more. A done/dropped task's clean
  worktree whose commits are on the task's own origin branch (fetched by that prune, so a stale tracking ref is never
  trusted) is removed and its local branch is now kept; a landed one still loses its branch, but not while another
  worktree has it checked out. Lines read `removed<TAB><p>/<T><TAB>landed on <base><TAB>branch … deleted` and
  `removed<TAB><p>/<T><TAB>pushed to origin<TAB>branch … kept`. A worktree with a merge, cherry-pick, revert, rebase or
  bisect in progress, or whose path is or runs through a symlink (`git worktree remove` deleted what the link pointed
  at), is kept (docs/projects.md, T1177).
- A message between paired peers (`bin/toli talk`) may now be 64 KB instead of 16 KB, so a long feedback list goes in
  one message. `talk` to a paired peer warns only past 16 KB, the most a peer on toli v0.7.5 or before takes (it
  refuses a longer one, and it comes back cancelled), where it warned past 4 KB, and refuses a message over 64 KB
  before queueing it instead of sending one the peer refuses; to another fleet machine over ssh the 4 KB warning is
  unchanged. A long message wakes the receiving lead with its first 4000 characters and the path of the inbox file with
  all of it. Files are still not carried between peers: work goes by `delegate --brief` (docs/peers.md "The
  envelope", docs/sardars.md).
- toli no longer reads container names out of a project's notes (`- Pause during builds:` / `- Stop during builds:`
  in `## Local stack`): words around the names were taken for containers, and the containers meant were not paused.
  `bin/toli migrate` (run by `bin/toli upgrade`) moves a declaration that is a plain comma-separated list of names into
  the project's settings and names any line it could not (docs/projects.md "Live-stack mode").
- The update check runs every day instead of every 3 days, and a release that replaced another since the last check
  waits an hour, re-checked then, before the digest names it: two releases cut inside an hour are told once, as the
  newer one, instead of asking about an upgrade twice (docs/install.md "Update check").
- `bin/toli init` on a new machine with less free disk than the disk keeper's default floor sets
  `capacity.diskKeepGB` to half of the free disk and says so, so the first tick never deletes build folders on a
  fresh install (docs/disk.md "The floor at setup").
- A pairing or permission step (`peer accept`, `allow`, `deny`, `trust`, `introduce`, `remove`, `peer add`) is logged
  as the owner's only at a terminal outside any agent run. In a `bin/toli exec` another machine issued, a jawan's
  task or the Sardar's turn it is the Sardar's (`--why` required), logged `by the sardar for <machine>'s exec` for an
  exec, and `--by owner` is refused there, naming `task hold --owner-only` for a step only the owner may take
  (docs/peers.md "Pairing").
- Messages to an unreachable peer: `peer list` (and `--json`'s `waiting`) and `peer status` show per peer how many
  wait, the oldest's age, the failed tries since it last answered with the last error, and when it is tried next
  (`state/outbox-retries.json`). After 3 days the waiting alert escalates once, asking for the user's decision, and
  the daily reminders stop; `outbox list` (`stale` in `--json`), `peer list` and the "waiting to send" lines flag
  those items stale (docs/peers.md "The queue").
- `bin/toli task wait` takes a held task: it records the wait and the task stays held, its question still in Needs
  you. A done or dropped task is refused naming `task start --reopen`, and `task answer` on a task that is not held
  names that only a held task takes an answer.
- A jawan's final output in its inbox item and an item body in a full wake are shortened on line boundaries, never
  inside a line, and the shortened text names the file holding the whole of it, relative to toli's root.

## v0.7.5 - 2026-11-25

### Fixed

- `peer add <coordinator> --fleet` no longer gets a machine introduced to the fleet with more than it may do on the
  coordinator: the introduction grants only its permissions there, and one the coordinator does not let `talk` gets
  the roster alone (docs/peers.md "Talking on the office network", T2802).

## v0.7.4 - 2026-11-25

### Added

- Tolis on the office network talk with no setup: `bin/toli peer add <host>` to a machine reached over NetBird
  (`peer.openNetworks`, default 100.64.0.0/10) pairs both ways at once, with no code, no `peer accept` and no
  expiry, and every permission; the host's lead gets one inbox item. Keys stay pinned: a name already pinned with
  another key, or a key pinned under another name, is refused and raised to the lead as `someone may be passing for
<name>`, and a removed peer stays removed. Outside the open networks pairing still takes the 4-digit code.
  `bin/toli peer add <coordinator> --fleet` also pins every fleet box from the coordinator's signed roster and pairs
  with each one it reaches, so a new person's Mac joins the whole fleet in one step. The coordinator can also
  introduce a machine to every box that granted it the new `introduce` permission (`peer introduce <peer> --fleet`,
  `--status`, `--emit-trust-script`; introduced pins expire after 180 days unless its tick renews them; `peer remove
--fleet` / `--introduced-by` revoke them). An introduced pin goes through its introducer when its addresses fail,
  and a relay nudges a recipient it reaches to pull at once; `doctor` warns about a worker with no introducer, pins
  about to expire and held items nobody collects (docs/peers.md "Talking on the office network", T2802, T2843).

### Changed

- A pairing code now works for 10 minutes instead of 2, so a code read out by phone or chat a few minutes late still
  pairs. `peer.codeTtlMinutes` in config/machine.json sets it per machine; `TOLI_PEER_CODE_TTL_MS` in the listener's
  environment still wins, and `peer accept` and the request's inbox item say how long the code lives
  (docs/peers.md, T2804).

### Fixed

- The release catch-up no longer merges a release into a per-task fix or PR branch. It merged main's tag into any
  live task's branch and into whatever branch the clone was on, so a fix branch based on develop got a release from
  main in its pull request. It now merges only into the project's working branch (`project set --branch`) and logs
  one `skipped: not <p>'s working branch` line for each other checked-out branch; a per-task project's working
  branch (the base its pull requests target, say develop) takes only a release already on its origin copy.
  `catch-up undo` still takes back a recorded merge in any branch (docs/projects.md "Release catch-up", T2800).
- A task branch renamed in its workspace (`git branch -m`, to a project's own naming such as an issue key) no longer
  splits commit from push: toli follows a rename it can see, records the new name on the task, and
  `bin/toli commit|push|pr --task` all act on it. On any other branch `bin/toli push` and `pr create` now refuse as
  commit does, instead of pushing a branch without the task's commits (docs/projects.md, T85).
- Fleet probes no longer stay in backoff after this machine's own network comes back: a `Network is unreachable`
  failure, or a pass in which every probed machine fails at once, is a local outage and backs no machine off, and
  `task list --fleet` reaching a machine clears its backoff, so `fleet check` and `fleet queues` probe it again at once
  instead of reporting it unreachable from stale backoff (docs/fleet.md, T2742).
- Raising `capacity.buildSlots` in config/machine.json while heavy builds wait now takes effect at once: each waiter
  reads the cap again on every poll, instead of keeping the one it read on joining the line until restarted
  (docs/fleet.md, T2740).
- A machine that pulls its messages gets them within a minute again, not hours later: every HTTPS request to a peer
  first completes a TLS handshake with its pinned certificate within 5 s, where a bare TCP connect let an address a
  VPN accepts and never hands on stall each request about 75 s, and the pull asks every peer at once instead of one
  after another, so one dead peer holds back no other's messages. A machine marked `"inbound": false` only on the
  fleet list (nobody ssh-es into it) no longer tells its peers to push nothing to it, so a listener that takes pushes
  gets them at once; only its own `--inbound off` does that. A pull now also asks peers marked pull-only, so two
  machines that each think the other only pulls still hear each other (docs/peers.md, T2775).
- A peer's old addresses no longer slow every request to it: its addresses' TLS handshakes are probed all at once,
  and the request goes to the first that completed one. An address that has failed every handshake for 24 hours
  while another address of that peer answers is dropped from config/peers.json, and peer.log and the inbox say
  `address for <peer> changed` with the dropped and the answering address (docs/peers.md, T2775).
- Messages sent through a relay now reach a recipient whose listener runs: every machine's minute tick pulls from its
  paired peers, so what a relay holds for it is collected within a minute. Before, only a machine with its listener
  off or marked pull-only pulled, and items a relay held for any other recipient waited there for good
  (docs/peers.md, T2775).

## v0.7.3 - 2026-11-24

### Changed

- Briefs cite the project's VISION.md (fdf184a)
- push --gate: no second slot wait for a hook asking gate check (T28) (3d21ba7)
- low-battery alert and fleet reboot --drain (T497) (ce62973)
- Keep only the newest 5 GitHub Release entries on each publish (74348b0)
- commit hooks: task worktrees borrow main node_modules (T302) (92a33ab)

### Fixed

- give each scoped build its own sccache server (T24) (7772af3)
- prune survives gh failures and skips drafts (T2285) (432212d)
- a lead harness in the toli root is a live lead (T2563) (358e321)
- match omp's worker daemon by program and argument (T2547) (b412017)
- omp's idle worker daemon no longer holds a target (T2547) (59cf876)
- forwarded work's handback goes to its delegator (T2517) (c12bdcd)
- just check and release record a gate pass the push reuses (T2534) (8999b02)

## v0.7.2 - 2026-11-23

### Added

- Each kind of work runs on the models chosen for it, from any provider, and native subagents follow too. Testing is
  its own kind (`qa`, plus `desk` for a QA desk) on the cheaper standard list, and a lead's omp `task` subagents no
  longer default to the lead's own model: `bin/toli harness sync` writes one omp agent per kind,
  `.omp/agents/toli-<kind>.md`, with that kind's ordered model list (`agent: toli-qa` for a testing slice). Briefs
  name their kind with a `Work:` header line, which `spawn` and `exec` read. The defaults moved out of the code into
  `src/harness/default-models.json` (Sonnet 5.5, 5, 4.6 for scout, qa and desk; Haiku for mechanical; Opus for
  verify and release; code changes on the harness default), and `bin/toli models show|set|unset|check [--fleet]` shows
  and changes them with any model id the harness accepts, as an ordered list whose first model this machine can run
  wins, on one machine or the whole fleet; `check` reads what omp can run and fails when a list has none, so a
  switch to another provider is checked before work runs on it (docs/harnesses.md, T2450).
- A reply to a spawned jawan's own `talk` reaches that jawan. Its talk names its run (`- run: <id> (task T<n>)`) and
  how to answer it, `bin/toli talk <machine> --run <id> "<reply>"`; the receiving machine files that reply with the
  run while it, or a continuation of it, is alive, where the jawan reads it with
  `bin/toli run replies [--wait <minutes>]`. Once the run has ended the reply goes to the lead's inbox, with a note
  naming the run (docs/sardars.md "Replies to a jawan's talk", T815; ported onto develop as T2492).

### Changed

- Every browser a toli harness session starts uses fake media, never the machine's real camera or microphone: the
  lead, its native subagents and `bin/toli spawn` jawans get `PUPPETEER_EXECUTABLE_PATH` at the new wrapper
  `bin/chrome-fake-media`, which runs the real Chrome (`TOLI_CHROME`, else the usual install paths) with
  `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`. `config/machine.json`
  `{ "browser": { "fakeVideoFile": "<file>.y4m" } }` (or `TOLI_FAKE_VIDEO_FILE`) makes the fake camera play that file
  (default none: Chrome's test pattern). A shared browser already running picks this up only when it restarts
  (docs/harnesses.md "Browsers use fake media", T454; ported onto develop as T2494).

### Fixed

- A push whose pre-push hook skips its gate on a sealed pass no longer has to wait for a heavy-build slot. A
  `bin/toli push --gate` that passed after 64 minutes queued for a slot again, behind other gates, only to run the
  hook's cheap steps: toli takes the slot before the hook runs and cannot tell which of a hook's steps are heavy. A
  hook that runs its heavy steps through `bin/toli build-slot --` now says so with `# toli-push-slot-at-heavy-step`:
  the push runs it without a slot, a hook that takes the sealed pass ends without queueing, and one that runs its gate
  takes a slot at that step and holds it to the end. Other hooks keep one slot for the whole push (docs/delivery.md,
  Gates; T2408).

- The queue balancer no longer offers a machine work of a project it never takes. An offer only checked that the
  target had the project's clone and, for ship work, that it had not marked the project verify-only, so a machine
  kept for other work (a release rail) was offered another lead's kit tasks every period, five times
  in one night, and declined each. A lead now says so on its own machine with `bin/toli lead decline <p>` (`--clear`
  undoes it), kept as `lead.declines` in `config/machine.json` and published as `queue.declines` in `resources --json`:
  `pick --project <p>` passes that machine over for any shape, the balancing offers list no task of that project
  for it (the next machine that takes it gets the offer), and `fleet queues` shows it (docs/sardars.md, T2403).

- `bin/toli commit --patch` of a rename (a `git diff -M` patch) now removes the old file from the working tree. The
  patch's paths were read from `git apply --numstat`, which names only a rename's new path, so the old file was
  never brought to the commit: it stayed behind untracked, byte-identical to what the commit removed (a project's two
  renumbered migrations), and a rename patch alone was refused for changing a path it did not name. The paths are now
  read from the private index before and after each patch, both sides of a rename included (T2362).

- A gate runner no longer outlives the push or `gate run` that started it, and a cancelled gate no longer keeps its
  heavy-build slot. The detached runner was built to outlive its caller, so a gate whose push was cancelled, or had
  landed another way, ran on with nobody waiting: a jawan's pre-push `just test all` held a machine's only slot for
  1h41m, and a gate cancelled while queued took slot 1 and held it for 1h55m. Now each gate record lists the
  processes waiting on it (`callers`, pid and start time). A caller that comes back within a minute joins the same
  run, but once every caller has been gone for a minute the runner leaves the slot's line (the recipe never runs) or
  stops its recipe's whole process group and frees the slot, recording the gate `killed` with the reason. A pid
  since handed to another process is not taken for a caller, and a caller is never signalled. `gate stop` also stops,
  at once, a gate whose callers are all gone (the way to cancel one), and refuses while a caller still waits. A
  `bin/toli push` (or `build-slot --`) stopped by SIGTERM, SIGINT or SIGHUP now stops its command's whole process
  tree, so a pre-push hook's check never runs on orphaned after `git push` was stopped (docs/delivery.md "Gates",
  docs/fleet.md, T2310).
- A jawan brief sent with `bin/toli talk` is no longer held as a question for the receiving machine's user. Verify
  briefs sent in parts quoted the template's `task hold ... --option "<choice> => <what happens then>"` line, so the
  receiving toli read toli's own hold format and held each part as `<machine> asks for the user's word: ...` with the
  placeholders as options, and delegation sync carried them to the delegator's Needs-you queue. Now a peer message
  that starts with `TOLI_BRIEF` (after a part marker such as `1/3`) never asks; a message that only quotes the hold
  template (no real option of any kind, its question itself a placeholder) is no question, while a real question
  beside a quoted template is held, its options in any form, with the template cut from its text; placeholder
  options are never parsed; `bin/toli task hold` refuses an option whose choice or outcome is an unfilled `<...>`
  placeholder; `bin/toli talk` warns when its words start with `TOLI_BRIEF` or run over 4 KB and names
  `bin/toli delegate <machine> "<title>" --brief <file>`; and the headless lead is told to ask the sender to delegate
  such a message, never to hold it (docs/sardars.md, T2300).
- A peer question addressed to another person is no longer held for this machine's user. A peer cc'd a machine on a
  question for another machine's user, and the cc'd machine's lead held it as `<peer> asks for the user's word`. Once
  a first name or alias is set in config/persona.json, a peer message addressed `question for <name>` where no
  addressee is one of the user's names is delivered as information, and `<name>'s word` for someone else asks
  nothing; a question for one of the user's own names still holds (docs/sardars.md "Questions for the user", T2300).
- One release now gets one merge run per project clone. A release produced two queued runs in the same second: the
  release catch-up's, and one a scheduled job started with a brief naming the tag but no task, which the catch-up's
  holds never saw (they skipped queued runs and read only tasks). Now the catch-up scan and `catch-up merge` hold a
  branch while another queued or live run of the clone merges the tag by its brief, and `bin/toli spawn` refuses a
  run whose brief merges a tag a queued or live catch-up run merges, naming that run. A brief merges a tag only on a
  line that says merge and names it as a whole release name (not inside `v1.2.3-rc.1`), so a hotfix brief that only
  mentions the release still spawns, and a run in a task worktree never counts. Spawn checks again under the
  jawan-slots lock it records runs under, so of two starts in the same second the later one sees the first. A task
  run is checked before its workspace is prepared, and `--replace` stops the live run only under that lock once the
  check passed, so a refused spawn neither switches the shared clone nor leaves the task without its jawan; a run that
  ended before that lock is left as it is rather than failing the spawn with `<id> is not running`. Runs for other
  tags are not affected (docs/projects.md "Release catch-up", T2298).
- A release catch-up no longer merges a release that a held task plans to merge. Only queued and active tasks counted,
  so a task held for the user's word on that merge was passed over and the catch-up made the same merge meanwhile. A
  held task whose title or brief names the tag, or that a catch-up note handed the merge, now holds the branch too.
  `bin/toli push` already ignores a queued run that has not started (the T2276 catch-up entry below); a new test
  covers that path (docs/projects.md "Release catch-up", T2313).
- A run the lead service or the tick starts now finds the toolchains under the home folder. Started with the service's
  minimal PATH, catch-up jawans lacked `~/.cargo/bin`, so `bin/toli commit` refused every staged `Cargo.lock` until
  the jawan put it on PATH by hand. Every toli command now appends the tool folders its PATH lacks and that exist
  (`$CARGO_HOME/bin` or `~/.cargo/bin`, `$BUN_INSTALL/bin` or `~/.bun/bin`, `~/.local/bin`, `~/bin`,
  `/opt/homebrew/bin`, `/usr/local/bin`) as it starts, whatever started it, so jawans, catch-ups, jobs, gates, pushes
  and commit checks all get them; they go after the existing PATH, so a jawan's cargo shim stays first. As ssh's
  StrictModes asks, a folder is added only when it and each folder above it (up to the home folder, or `/`) are owned
  by the user or root, not world-writable, and group-writable only for a group the user is in; a PATH entry with a
  trailing slash counts as the same folder. The `bin/toli` launcher no longer appends bun's folder when PATH already
  holds it. A `Cargo.lock` check that finds no cargo now refuses with `cargo not found on PATH` and the PATH it
  searched (docs/harnesses.md "Service environment", T2266).
- A machine's queue now counts the tasks parked for a free jawan slot there. A lead at cap that recorded its waiting
  pieces with `bin/toli task wait T<n> --on "next free slot (3/3 busy)"` showed only its queued tasks, so one worker
  with 11 such pieces behind 3 busy slots read as 3 deep in `fleet queues`, and another machine moved more work to it.
  A wait whose `--on` text starts with `slot`, or with `free slot` after at most one `a`, `the` or `next` (one word
  that is no other slot kind, such as `build` or `gpu`, may sit between `free` and `slot`), and then ends or goes on
  with `:`, `;`, `,`, `(` or the word `after`, is now queue, unless it names another fleet machine as `on <machine>`:
  `resources --json` publishes it as `slotWaits` and adds it to `depth`, so `pick`, `fleet queues`, the balancing
  pass (which now offers it too), `fleet check`'s idle machines and the idle-machine watchdog all see it, and the
  last two take exactly the slot waits the queue counts. Offer commands now end in `--for T<n>`, so a taken offer
  marks the task delegated away and it leaves this machine's queue and fleet check; a slot wait that still names an
  earlier subagent counts as having no jawan of its own, so the taken offer is its delegation, not a slice, and it
  closes with the other machine's work. Waits on a person, a release, a
  push or another machine, held tasks, tasks a live run works on and delegated ones still count nothing. A machine on
  an older toli publishes no `slotWaits` and keeps its own depth (docs/fleet.md "Oversight", T2265).
- A gate a jawan started no longer outlives the jawan. When a `bin/toli spawn` run ends (it finished, failed, was
  killed with `bin/toli run kill`, or its session ended) without a continuation, toli stops the gate runners only
  jawans started or joined, with every process they started (SIGTERM, then SIGKILL after 20 seconds), and records
  them `killed` with the reason. A runner is signalled only while its recorded pid, start time and command still match,
  so a pid since handed to another process is never signalled. `bin/toli gate stop <sha|id>` does the same by hand
  for one such gate, and refuses a gate a live jawan owns (naming it) or one no jawan owns; a gate being stopped is
  marked `stopping` under its lock and never joined. A gate that runs over 3 times the median of its recipe's recent
  passes and then prints nothing for 5 minutes, or prints runners' failure lines for 30 minutes, is now stopped and
  recorded `runaway` instead of being left to finish; time waiting for a heavy-build slot counts in neither
  (docs/delivery.md "Gates: long checks run once per tree", T2256).
- A project's push check no longer waits in line for a heavy-build slot before its cheap steps. A project whose gate
  recipes and pre-push hook run their heavy steps (cargo, a test suite) through `bin/toli build-slot --` sets
  `bin/toli project set <p> --slot-at-heavy-step yes`; its gate runner and `bin/toli push` then run the guards,
  spelling, formatting, type checks and lint without a slot, take one at the first heavy step and hold it to the
  check's end, so a check failing on a cheap step never queues at all. A check waiting there logs
  `toli: still waiting for a heavy-build slot` every third of its stall minutes, so the wait is never taken for a
  stall. One speed review measured a 1.9-minute check waiting 18.4 minutes for the slot, and 18 minutes of steps
  taking 65 (docs/fleet.md "Heavy-build slots", T2257).
- A paired peer whose listener was off for a moment (`peer listen off`, then on) is pushed to again once it is back.
  A pull made while its listener was off marked it pull-only (`inbound: false` in the sender's `config/peers.json`),
  and nothing cleared that while its listener ran, so a send to it only queued, waiting for the tick's retry or a pull
  that never came. Only a machine configured to take no inbound connection (`--inbound off`) now says so, in its pulls
  and its announces; a pull or an announce without the flag clears it. A machine whose listener is off but is not
  configured so is now tried first, like any peer, then pulls what waits. `bin/toli doctor` warns (`peer-pull-only`)
  about a peer marked pull-only that has not pulled for 10 minutes (docs/peers.md "A peer that takes no inbound
  connection", T2246; found and fixed on a Linux worker's toli, its T657).
- `bin/toli commit --merge <ref> --resolved` now takes fixes on a clean merge too, not only on a conflicted one: a
  merge without conflicts can leave a file stale (an allowlist naming a path an earlier merge moved) so that the bare
  merge fails the project's pre-commit hook, and a fix to a merged file was refused unless it was a lock file. Paths
  named after `--` and `--patch` diffs now land in the one two-parent merge commit, listed in `Merge-amended:`
  trailers, under every check a resolved conflicted merge gets (gitleaks on the staged set, the revert check, both
  hooks, the branch-moved refusal). `--resolved` on a clean merge that names no fix is still refused; without
  `--resolved` a clean merge still refuses edits to the paths it changes (but lock files), and now says to add it
  (docs/development.md, T2254).
- Fleet commands no longer wait minutes on machines that are down. `fleet queues` timed out at 100 s and
  `fleet check` took 120 s with three dead hosts: a mesh VPN accepts the TCP connection to a host that is off the
  network, so a paired peer's HTTPS status request waited its full two minutes before ssh was tried. The fleet probes
  now cap that HTTPS try at 10 s and use a 5 s ssh `ConnectTimeout`; a machine no route reached is backed off in
  `state/reach.json` (`fleet:<name>`, the tick's 30 s doubling to 10 minute schedule), as is an ssh-only machine the
  tick's own ssh has backed off, and is not probed until then. Its row says why at once and shows the last snapshot
  seen from it marked stale (`stale, last seen <at>: ...`, `lastSeen` in `--json`), never ranked or picked.
  `digest --fleet` no longer asks such a machine for its digest (it asked each one in turn with a 15 s connect
  timeout); it asks the others up to 8 at once with a 5 s one, in fleet order (docs/fleet.md "Unreachable
  machines", T2258).
- A lead session that grows too big is told to stow and restart before the out-of-memory killer ends it (and others
  with it): past `lead.sessionMemoryGB` of resident memory (default 8), the minute tick posts one inbox item per
  session to this machine's lead recommending `/stow` and a fresh session. toli never stops or signals the session
  (docs/sardars.md "A Sardar session that grows too big", T2258).
- The disk keeper sweeps stale artifacts out of idle cargo targets before it deletes any target whole: entries of
  `<profile>/{deps,build,.fingerprint,incremental}` nothing used for `capacity.diskSweepStaleMinutes`, under cargo's
  locks, re-measuring free disk after each target. A whole target goes only if free disk is still under the floor
  after the sweep. A release train's or held build slot's clone is neither swept nor deleted over the emergency level;
  under it, it is swept first and goes whole only if that is not enough. One builder's `target/debug/deps` regrew to
  190 GB of stale rlibs from past lane builds, and the keeper's only answer was the whole target (docs/disk.md, T2259).
- Native subagents' test suites now wait for a heavy-build slot, as their cargo builds already did: a Node test runner
  (Vitest, Jest, `playwright test`) through toli's Node preload, `--require`d in `NODE_OPTIONS` by a stable stub
  (`~/.toli/preload/node-<hash>.cjs`) that does nothing once the preload is gone, and `bun test` through toli's bun
  shim, which a lead session and its native subagents inherit as they do the cargo shim. `capacity.maxRuns` still
  counts only subagents recorded on an open task: a lead's scouts and reviewers take no jawan slot. Builders had run
  13 vitest and 16 cargo processes on 12 cores beside one build slot (docs/fleet.md "Heavy-build slots", T2259).
- A release catch-up no longer merges into a project someone is working in. It saw only `bin/toli spawn` runs, so one
  merged a release on top of a native subagent's work-in-progress commit, failed its checks and left the merge behind,
  and a queued one blocked the working jawan's push. A branch is now held, and tried again on a later scan, while a
  live native subagent is recorded on an active task of the project (the signal `capacity.maxRuns` counts), while its
  checkout has uncommitted changes or commits not on origin's copy of the branch other than earlier catch-up merges,
  or while an open task already plans the merge (its title or brief names the tag, or a catch-up note handed it the
  merge); a catch-up dispatched on a task passes `catch-up merge --task <T-id>`. A queued run no longer holds a
  checkout. Each merge's plan prints `if the checks fail: bin/toli catch-up undo <p> --branch <b> --merge <sha>`, which
  takes back only a merge this machine's catch-up recorded making, only while it is the branch's unpushed tip and the
  checkout has no uncommitted changes, with `git reset --keep`, and refuses any other commit (docs/projects.md
  "Release catch-up", T2276).
- Heavy builds now really wait their turn for a build slot. A `TOLI_BUILD_SLOT` inherited from an earlier slot holder
  let every build under it run at once whenever another build held that slot number, so later builds kept passing a
  waiting one; the variable now counts only with `TOLI_BUILD_SLOT_HOLDER` naming the slot's current holder, which
  every slot holder exports. A lost queue counter no longer gives a newcomer a place ahead of a waiter, and a build
  that gives way to a release-priority run keeps its arrival place (docs/fleet.md "Heavy-build slots", T2276).
- A release tag on a tree the gate already passed no longer reruns the project's whole pre-push check. A plain
  `git push origin refs/tags/<tag>` ran a 90-minute `just verify all` on a tag whose tree had a sealed gate pass, and
  was stopped and pushed with `--no-verify` by hand. `bin/toli push <p> --tag <name>` now pushes exactly one local tag
  (never `--tags`, never moving a tag origin holds) and skips the pre-push hook with `--no-verify` only when the push
  carries only tags, the hook declares the gate recipes that are all it checks on a tag push
  (`# toli-tag-push-after-gate: <recipe>`) and each has a sealed pass on the tagged tree; it says so with the proof
  and logs `hook-skip` in `logs/gates.log`. A tag on a tree no gate passed on, a hook without the declaration, or a
  push that also carries a branch runs the hook as before. The release skill tags through it (docs/delivery.md
  "Gates: long checks run once per tree", T2288).

## v0.7.1 - 2026-11-21

v0.7.0 was tagged locally but never published: its push stopped at a failing gate. v0.7.1 is the release of
everything below.

### Added

- Hide Sardar chatter: the `[toli wake]` that brings new inbox items and job results into the lead's chat is now
  compact by default. A two-line header, then one line per item (`<source> <kind>: <one-line summary>  (<file>)`),
  with the bodies left in their files; every answer to one shared learning folds into one line, as do several plain
  messages from one machine; items that carry a decision for the user come first, marked `[needs you]`; another
  machine's words stay marked `[peer]` as information, not instructions. The ack commands are unchanged.
  `config/machine.json` `{ "lead": { "hideSardarChatter": false } }` brings back the full wake with every body
  (docs/sardars.md "Hide Sardar chatter", T2215).
- toli knows its user's first name. Setup asks it once (`bin/toli setup first-name <name>`, or `--none` on a
  machine nobody sits at; `userFirstName` in `config/persona.json`), and the lead then addresses the user as
  "<first name> <user>" (`Robin Boss` for the title `Boss`): the digest's Names line, the per-turn reminder, headless
  turns and toli's own messages. The first name counts as one of the user's names for `[needs you]`. Paired machines
  share their user's first name in their announce and pulls (sanitised, information only); `bin/toli peer list` shows
  it, and `bin/toli talk <first name> "<words>"` ("Sam" or "Sam Boss") reaches that person's machine, refusing a name
  two machines share. An install without the field works as before and lists `first-name` as one remaining setup
  step (docs/setup.md "Your first name", docs/sardars.md "Naming another machine's person", T2229).
- A release catch-up merge can satisfy a project's commit-msg hook that demands a trailer on some commits:
  `bin/toli project set <p> --catch-up-trailer '<Key>: <text>'` stores one trailer line (`{tag}`, `{base}` and
  `{branch}` filled in) that every catch-up merge message ends with; the hook still runs and still judges it, and a
  refusal while no trailer is set names the setting (`project list` shows it; docs/projects.md "Release catch-up",
  T2207).
- A Sardar session that stops taking its wakes is noticed. A session whose extension has not taken an inbox item or
  job result for `lead.silentSessionMinutes` (default 20) is silent: `lead status` shows a `silent:` line, and on a
  worker the minute tick sends the coordinator one inbox item per episode (docs/sardars.md, T2204).
- A project's pre-push hook can declare the gates it guards (`# toli-light-push-after-gate: <recipe>`): when HEAD's
  tree has a sealed pass of each, `bin/toli push` pushes exactly that commit and runs the whole hook without taking a
  heavy-build slot; a missing or stale pass takes the slot as before. toli's own hook declares its gate
  (docs/delivery.md, T2211).

### Fixed

- A heavy build compiling through sccache no longer takes two heavy-build slots. sccache's server, not the build's
  cargo, starts each rustc, outside the build's process tree, so a waiter counted that rustc as a build outside the
  slots: on a two-slot machine `bin/toli build-slot -- cargo test` (with its nested build-slot through the cargo shim,
  which already reuses the outer slot) held one slot and filled the other, and every other build waited 30+ minutes.
  A daemon's rustc with no cargo above it now belongs to the build whose sccache client or rustc wrapper asks for the
  same compilation (crate name and cargo's `-C metadata` hash): it counts in that build's slot, keeps that slot from
  looking idle while it compiles, and counts outside the slots only when no build in a slot asked for it
  (docs/fleet.md "Builds outside the slots", T2244).
- `bin/toli disk keep` run by hand or from a script (and `bin/toli doctor`) no longer hangs on macOS in its scan for
  build folders outside the clones. The scan opened `$TMPDIR/com.apple.replayd/TemporaryItems`, which macOS guards
  with a privacy prompt; the read waits for an answer that never comes and Bun retries it forever. Folders named
  `TemporaryItems` are now skipped like `Library`, and each scan root (`/tmp`, `$TMPDIR`, the home folder) is walked
  in a process of its own that is stopped 5 s past the root's 60 s limit, so any other folder that never answers
  costs at most that: what was found is still listed, and the folder it gave up on is named
  (`the scan gave up on <folder>`; `outsideScanUnanswered` in `--json`) (docs/disk.md "Builds outside the clones",
  T2243).
- `bin/toli push` no longer runs a project's pre-push check in a checkout a release train is using: it refuses a
  checkout on a `release/*` branch, or one a live jawan holds (the release catch-up's own check: a spawn run working
  there, or a live native subagent whose task records it as its workspace), naming who holds it. The train itself
  pushes with `--release-train`; a task's own jawan names its task with `--task` (docs/projects.md "Git hooks",
  T2232).
- The disk keeper frees unused Docker build caches before any checkout's `target/`: a volume whose name is a cache
  name of `capacity.diskCacheVolumes` or ends in `_<name>` (default `target`, `node_modules`, `cargo_target`,
  `cargo_registry`, `cargo_git`; a compose data volume of a project named `cargo-api` stays), whose name does not look
  like data, and that no container mounts, running or stopped, now goes in step 1, largest first, only where Docker
  answers and never with `capacity.diskKeep` false, and only once a read-only look inside it (a local
  `busybox:latest`, never pulled) finds a cargo, npm/pnpm/yarn or cargo-registry marker: a sync or export
  `<x>_target` stays. A malformed setting skips the step and alerts the inbox once.
  A `target/` in a main clone a live native jawan's task works in, or in a checkout a held heavy-build slot's build
  works in, stays until free disk is under the emergency level; a full disk still deletes it
  (docs/disk.md "What it deletes, in order", T2232).
- A delegated task's reports no longer pile up while its delegator is unreachable. Every change to the task (a note
  copied from the machine it was forwarded to, a new status) queued one more update, so a delegator away for an hour
  got a dozen copies; each update carries the whole task, so a new one now replaces the one still queued for that
  machine, and the delegator gets the latest once, with its wake (docs/sardars.md "Results and questions go back",
  T2226).
- A dead `turn in progress` record no longer leaves a machine's Sardar deaf to its inbox: a turn's pid counts only
  while ps lists it and it started before the record was written, the next lead pass clears a record whose process
  is gone (logged in `logs/lead.log`), and a second interactive session in toli's root neither replaces nor removes
  the first one's record (docs/sardars.md, T2204).
- The release catch-up skips a branch that is not checked out on this machine (a clone switched to a release
  train's branch) and a checkout a live jawan works in, retrying on the next scan; `bin/toli push` refuses before any
  hook runs when the checkout is on another branch (docs/projects.md "Release catch-up", T2203).
- The release catch-up skips a branch whose tip is already on `origin/<main>` (its work landed), so no jawan starts
  for it (T2209).
- `bin/toli commit` honours a project's `.gitleaksignore` and `[extend]` config chain without trusting text nobody
  reviewed: toli, not gitleaks, applies the staged ignore file, and only to the exact lines a commit reviewed
  (a plain `<file>:<rule>:<line>` entry needs the commit that added it while the file held those lines); another
  secret at an ignored place is refused. Extend paths use the staged configs; a config that does not parse, an
  absolute or escaping extend path, one naming the ignore file, a chain left with no rule, and any gitleaks failure
  other than findings refuse the commit as unscanned (docs/development.md, T2209).
- `bin/toli commit --merge` lands a merge of an annotated tag: the merge head is peeled to its commit instead of
  being refused as a tag object (T2208).
- A peer that only pulls no longer waits for its own next pull: the minute tick tries each queued item for it once
  over HTTPS when it has an address, backing off 30 s doubling to 10 minutes while none answers, and the waiting
  alert is sent only after a failed retry (docs/peers.md, T2172).

## v0.6.0 - 2026-11-21

### Added

- A per-task project can also run a release train. `bin/toli workspace prepare T<n> --same-branch` pins one task to
  the clone on the project's fixed `--branch`, whatever the project's strategy: `bin/toli commit <p> --task T<n>`
  then commits there (with the usual fixed-branch check), while every other task keeps its own task branch or
  worktree and a commit without `--task` is still refused. The pin holds whatever the task's status, refuses while
  the task's own worktree or branch holds unlanded work, and `workspace prepare T<n> --reset` drops it.
  `bin/toli project set <p> --base-branch <b>|none` names the branch task branches start from and PR/MRs target when
  it is not the fixed `--branch` (for example a project on a nightly branch whose tasks start from `main`); unset,
  they start from `--branch` as before (docs/projects.md "Workspace strategy").
- The time limit on a project's commit hooks is configurable. `bin/toli commit` stopped a pre-commit or commit-msg
  hook after a fixed 300 s, so a project whose pre-commit takes longer (a large catch-up merge) could not commit
  without patching toli. `bin/toli project set <p> --hook-timeout <seconds>|none|default` sets it per project
  (`none`: no limit), and `capacity.commitHookTimeoutSeconds` in `config/machine.json` (seconds or `"none"`) sets the
  machine's default, still 300 s when unset. A hook stopped at its limit now says so, naming both settings, instead of
  reporting a failed check. Each machine that commits to a slow project sets its own limit, e.g.
  `bin/toli project set <p> --hook-timeout 900`; toli's `local/hooks/` scripts keep their separate 5-minute
  limit (docs/projects.md "Git hooks", T2013, T2091).
- Every machine now catches up with each project release. When a project's main carries a new `vX.Y.Z` tag, the
  tick's background `bin/toli catch-up scan` (every 10 minutes; by hand on a release notice) starts one catch-up jawan
  for that project on each machine with the clone, through the normal spawn path. It merges the release into the
  project's working branch and the branches of its active or held tasks with `bin/toli commit`'s `--merge`
  (`bin/toli catch-up merge`), skips a checkout another live jawan holds until the next scan, and on a conflict merges
  nothing, leaves the work as it was and notes the files on the task. It runs the project's quick checks
  (`bin/toli project set <p> --catch-up-checks "<command>"`, else the notes' checks) and pushes only a branch already
  on origin, never main, with the project's standing push grant and the normal hooks; anything else stays local and
  is reported. A machine that cannot run the project's push gate sets `bin/toli project set <p> --catch-up-push no`
  and keeps every catch-up merge local. On by default; `bin/toli project set <p> --catch-up no` turns it off on that
  machine
  (docs/projects.md "Release catch-up", T2142).
- `bin/toli spawn --first` queues a run ahead of the runs queued without it (first in, first out among `--first`
  runs; its continuations keep the place). It only reorders the queue: no running run stops, and the network hold,
  the disk hold and a run's `notBefore` still apply. `bin/toli runs` and the digest end each queued run's line with
  its place, `queue 1 (--first)` (docs/cli.md, docs/harnesses.md, T2158).
- A worker's held tasks reach the coordinator's Needs-you queue within a tick. Each minute tick on a worker sends its
  own held tasks (none delegated to it) to the coordinator through the outbox, where each is held once as
  `<worker>/T<n> asks: <question>` with its options in the worker's project. The user's `task answer` there is done
  at once and goes back to the worker's task; once the worker's task no longer holds that question (answered on
  either machine, dropped, re-held with another) the coordinator's copy closes. What was sent is kept in
  `state/raised-holds.json`. A delegated task still raises its hold to its delegator only, and a question for
  another Sardar never reaches the user (docs/sardars.md "Holds on a worker reach the coordinator", T2171).

### Fixed

- `bin/toli commit --merge` can land a clean merge that leaves a lock file stale (one side bumps the workspace
  version, the other adds a package that inherits it). The fixed `Cargo.lock` or `bun.lock` is now taken with
  `--resolved` or as a `--patch`, besides naming it, and the bare merge's lock refusal says how. The lock check still
  runs on the final commit, and the fix is listed in a `Merge-amended:` trailer (T2157).
- A push with a recorded gate pass handles a project whose pre-push hook runs more than the gate. `push --gate`
  cannot skip part of a hook, so the push now says whether that hook asks `bin/toli gate check` (its gate step is
  skipped on the passed tree) or never asks (its gate step reruns, with the guard to add). docs/delivery.md gives a
  hook that guards only its gate step, so its other steps still run, checks the ref tips being pushed, and finds toli
  from a worktree (T2156).
- `bin/toli fleet check` says why a machine is unreachable. A host off the mesh VPN read as an ssh banner timeout or
  an HTTPS certificate error, since a userspace VPN client accepts TCP to any mesh address. On a failed probe toli now
  asks the NetBird client (once per pass): a peer not connected, or an address that is no peer, reads
  `off the network: NetBird peer <name> is <state>, last handshake <ago>`; a connected peer keeps the probe's errors
  with its state appended. Without the client, a timeout, no route or banner timeout reads
  `no route / host down (<ssh error>)` without the HTTPS error. `delegate`'s verify-only check skips the read to keep
  its budget (T2140).
- The tick's background disk keeper always ends and never piles up. One stuck in a macOS privacy prompt (its
  report-only scan of the home folder opened `~/Music`) had already released its lock, so every tick under the floor
  started another: 140 hung keepers, about 6 GB of memory. The tick now starts `bin/toli disk keep --background`,
  which skips that scan (by hand `disk keep` still flags builds outside the clones), records its pid in
  `state/disk-keep.background.json`, starts no other while that keeper lives, and kills and replaces one still
  running after 1 h. Only a pid ps shows is still that `toli disk keep` is ever killed (docs/disk.md, T2170).

- A DNS outage no longer kills every working jawan. A run whose harness gave up on the model API with `EAI_AGAIN`,
  `ENOTFOUND` or `ECONNRESET` in its last lines (a non-zero exit) is recorded failed with `network fault: <line>` and
  continued through the resume chain in the same omp session, within `capacity.autoResume`, at most once per 10
  minutes per chain. While the model API host such a run failed to resolve still does not, no new jawan starts:
  spawns, continuations and the queue wait, `logs/network.log` gets one line, and queued runs start once it resolves
  (`spawn --now` starts one anyway). `fleet check` prints one `network fault` line when at least two and more than
  half of the other machines are unreachable the same way, instead of one line per host (docs/harnesses.md, T2149).

- A delegator's answer to a delegated task reaches its owner once. A delivery retried after its exit or receipt
  was lost re-ran `task answer` there, so an owner that had already finished the task got the same answer as a new
  "after this machine took it up again" note and wake each time. The answer item now carries its id, and the owner
  drops a copy it already applied (`task answer --answer-id`). The delegator refuses a second answer to a question it
  already answered until the owner reports again, refuses any answer to a task the owner reported done or dropped,
  and cancels an answer still queued when that report lands; a task the owner takes up again reports a new state, so
  its new question gets a new answer through. An answer pushed over ssh to a machine whose toli predates this is
  sent again at once without its id, the old way, so it is delivered now rather than queued until that machine
  upgrades. An answer that never arrives (refused by the owner on any route, `outbox cancel`, `outbox expire`) leaves
  its question open for a new answer (docs/sardars.md "Results and questions go back", T2151).
- The lead's balancing offers (`queue: offer work to <machine>`) no longer go to a machine that cannot take the
  work, nor repeat every period. A task is offered only to a machine that publishes its project's clone (its
  `resources --json` `projects`), so a machine that registered one project is not offered the others; when the
  shortest queue can take none of the queued work, the offer goes to the next machine still the gap below. The same
  task set offered to the same machine is posted once: a declined offer comes back only when the set changes
  (docs/sardars.md "Queues decide where work goes", T2153).
- toli's own test runs no longer fill the temp dir with `toli-*` folders (3,458 on one machine, some holding
  `projects/*/target` that `bin/toli disk keep` then flagged). Each test's temp dirs are now removed when it ends, the
  rest when the run ends, a test calling `process.exit` or a run stopped by SIGINT/SIGTERM/SIGHUP included; the next
  run removes what a run killed outright left; and the lock, pid-lock, runtime, ssh and cargo-home tests that made
  their own temp dirs use the shared `tempDir` too (docs/development.md "Git hooks and CI", T2150).
- `bin/toli delegate` and `bin/toli talk` no longer hang on a peer that stops answering. Behind a flapping VPN a
  delegate tried HTTPS for up to 60 s then ssh for up to 120 s with no output, so `timeout` killed it; each killed run
  left its item locked for 10 minutes, `outbox list` said "the outbox is empty", and every rerun queued another copy.
  A send someone waits for now gets a few seconds (5 s per HTTPS request, 5 s to connect and 10 s in all over ssh;
  `delegate`'s verify-only check shares that wait: 5 s in all, and a target that gave no answer in it is not tried
  again, so `delegate` returns as fast as `talk`), then says `queued for <machine>` and leaves the item to the minute
  tick, which sends it with the full timeouts. An item whose sending process is gone goes back to the queue at once
  (pid check), `outbox list` shows items being sent with `sending (pid N)` (`state` and `pid` in `--json`), and a
  rerun of the same delegation sends the copy already queued instead of making another (docs/peers.md "The queue",
  T2126).
- A queued jawan run for a task that is dropped or done never starts. Tasks dropped as duplicates still had their
  queued `bin/toli spawn` runs start hours later. `bin/toli task drop`, `task done` and `task handback` now cancel the
  task's queued runs (`T<n>: cancelled queued run <id>; it never started`), and the queue drain reads each run's
  task again before starting it, cancelling one whose task was closed elsewhere and logging it. Runs already started
  are never signalled (docs/harnesses.md "Jawan slots", T2127).
- A delegated task with a long title reports back again. Its status update's envelope title is the owner's id, the
  status and the title (`m2/T1 done: <title>`), so a title near the 191-character delegation limit made it longer
  than 200 and the delegator refused every done or held update ("title over 200 characters"): the chain broke
  silently. The receiver no longer holds an update's title to the limit (it applies by owner and id; the full title
  travels in the body), and the sender clips the label to 200 characters so a delegator not yet upgraded takes it
  too. Stored task titles are never cut, and `bin/toli delegate` still refuses a title over 191 characters
  (docs/peers.md, T2119).
- `bin/toli commit --patch` now leaves the patched files in the working tree at the new commit. It committed the
  hunks but left the files at their old content, so the clone showed the change as an uncommitted revert until the
  same patch was applied by hand. A patched file still holding the version the commit replaced is checked out from
  the commit; one already matching it stays; one holding anything else (your own uncommitted edit) is left as it is
  and named in a warning. Other uncommitted work is never touched (docs/development.md, T2106).
- The lead service no longer runs a headless turn beside a live interactive Sardar. A session that had left a wake
  unread for `lead.idleSessionMinutes` (one sitting at a permission prompt, say) was taken over by a headless turn,
  which then acted on the same inbox items as the session once someone typed into it, so the same tasks were
  delegated twice. The inbox now has one claim at a time, held by whichever starts first: a headless turn in
  progress, else the live interactive session, else a `lead attach`, each only while its pid is alive. No headless
  turn starts while a session holds it, however long its wakes stay unread (the digest and doctor still flag it); a
  session opened during a headless turn takes no wake until the turn ends; and a second interactive omp in toli's
  root takes none (`bin/toli wake --pid`, which the omp extension now passes) (docs/sardars.md "The lead on each
  machine", T2087).

- `bin/toli workspace prepare` (and `spawn --task`) no longer cuts a task branch from whatever branch the project
  clone is checked out on when the project names no `--branch` or `--base-branch` and the clone has no record of
  origin's HEAD. It asks origin for its default branch (`git remote set-head origin --auto`), else uses `main` or
  `master`, and starts the task from origin's copy, fetched first. A project whose fixed `--branch` is a per-machine
  nightly branch still starts tasks from that branch, as documented; `bin/toli project set <p> --base-branch main`
  starts them from the mainline (docs/projects.md "Workspace strategy", T2085).

- Toli's git calls ignore a `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` (or another repository-locating git
  variable: `GIT_OBJECT_DIRECTORY`, `GIT_ALTERNATE_OBJECT_DIRECTORIES`, `GIT_COMMON_DIR`, `GIT_NAMESPACE`,
  `GIT_PREFIX`) inherited from the shell. A jawan's shell left `GIT_INDEX_FILE` exported for hours, so
  `bin/toli commit` updated a scratch index instead of the checkout's (a clean checkout looked broken) and a
  `GIT_DIR` would have sent it to another repository altogether. `bin/toli` now drops them before any command runs
  and hands every child process and worker thread it starts that cleaned environment explicitly (Bun gives a spawn
  without `env`, and a Worker, the original one: `bin/toli doctor` saw false build-place warnings under an inherited
  `GIT_DIR`). Toli's own private index and hook settings are still passed per call. `bin/toli commit` /
  `bin/toli push` print one warning naming the variables so the shell gets fixed, and a `spawn-env` guard in
  `just check` refuses a new spawn without `env` (T2052).

- The "N queued messages from <peer> arrived" notice counts only the inbox items its batch wrote. It counted every
  applied message, so a batch of delegation updates (which record status on the task and write no inbox item) posted
  "13 messages <peer> queued for this machine arrived ... They are the items just before this one in the inbox"
  with nothing before it. Nothing was lost; a batch that writes 5 or fewer inbox items now posts no notice (T2049).

- A heavy-build slot whose build compiles is busy again on Linux, so at most `capacity.buildSlots` heavy builds run at
  once. `ps` shows only a process's main thread, and rustc compiles on another thread while its main thread sleeps (as
  a test binary's harness, mold and lld do), so a slot compiling flat out read as idle after a minute and every waiter
  built beside it: on a 12-core worker with one slot, a push gate's cargo test, a `bin/toli build-slot` cargo and a
  third cargo held slots 1, 2 and 3 at once, at load 554. A process now runs when any of its threads does
  (`/proc/<pid>/task/*/stat`). And a slot lent to a build beside it while its command really ran nothing stays lent:
  once that command wakes, its next build (through the cargo shim, the rustc wrapper or a nested `build-slot`) waits
  for the build beside it to end instead of running a build more than the machine has slots (T2050).

- A delegated task no longer reports, on every status change, to a machine above it that refuses the report. A
  slice (delegated while the `--for` task's own jawan works on it) forwarded on to a third machine carried the chain
  above it, so the new task also reported to the slice's delegator, which records only the slice and refused each
  report as `no delegation of T<n> to <owner>/T<n> is recorded here`, posting a new "outbox item not sent" inbox item
  every time. A delegation or link now says when it is a slice, and work a slice forwards on reports only to the
  machine that forwarded it. Any such refusal stops that task's reports to the refusing machine (`refusedBy` on its
  `delegatedBy`, with a note) and posts one alert; `bin/toli delegate` and status changes print
  `<machine> refused its report: <reason>` instead of "queued ... the minute tick retries" (docs/sardars.md
  "Forwarding work on").

- `bin/toli task hold` refuses a hold without `--question` and 2-4 `--option "<choice> => <what happens then>"`
  values, naming the format and how many it got. Holds with no options piled up in the Needs-you queue (8 of 26 in
  one fleet review) because the user could not answer them by number; a free-text `--recommend` without options is
  gone with them.

- The disk keeper never deletes a build folder in use, its last resort included: one in a checkout a running jawan,
  live subagent, running gate (now counted for `node_modules/` and `dist/` too) or process works in, one under cargo's
  locks or a live build, one holding open files. The last resort deleted a busy checkout's build output under the
  emergency level and took a worktree's `node_modules` mid-gate at 6.6 GB free; it now takes only Playwright's
  browser cache. A run that ends under the emergency level with only folders in use left pauses new jobs instead
  (`state/disk-hold.json`): one inbox item `disk full on <machine>: new jobs paused, ...` names each folder and what
  uses it, new jawan runs queue (`spawn --now` still starts one), queued runs and scheduled jobs wait, and the pause
  lifts once free disk is back over the emergency level (docs/disk.md "When only folders in use are left").

- A scheduled job's headless run has a deadline: `maxMinutes` in its `config/jobs.json` entry
  (`bin/toli job add --max-minutes <n>|none`), 30 minutes when unset. A 4-minute job ran 2 hours on a swapping
  machine because a run that kept making progress had no time limit. A run still going at its deadline is stopped
  and its result says `status: timed-out` (`Timed out: ...`), never `ok`; a rate-limit retry counts against the same
  deadline (docs/jobs.md).

- `bin/toli fleet check` and `bin/toli fleet status` no longer say "all clear" when they could not see the fleet.
  When more than half the machines are unreachable or unmeasured, the check's first line says
  `BLIND: N of M machines not checked (<names>)` instead of all clear, `--wake` posts it, and `fleet status` starts
  with `BLIND: N of M machines not measured (<names>)`. A coordinator that reached none of 15 machines for 2 h 44 m
  kept reporting all clear (docs/fleet.md "Oversight").

- A project's pre-commit hook under `bin/toli commit` no longer sees the checkout's ignored directories it links into
  the hook's tree as untracked files. A directory-only `.gitignore` pattern such as `node_modules/` does not match
  the symlink, so a hook reading untracked files (pretty-quick) crashed with EISDIR. The linked paths now go in a
  hook-only `core.excludesFile` after the user's own excludes.

- `bin/toli fleet say` and the first message of `bin/toli fleet start` reach an omp lead again. They submit with one
  key, Ctrl+S (`C-s`), the fleet's omp submit key (`tui.input.submit`; Enter is a newline there), which sends at once
  when the lead is idle and steers into its running turn when it is busy; Claude Code, Codex, Cursor, Grok and pi
  leads still submit with Enter, and `--key` still overrides. `fleet say --steer` is gone: the one key already steers.
  A pane counted as ready as soon as it showed a `────────` line, which a powerline shell prompt draws too, so on a
  slow omp start (about 20 s) the message was typed into the shell and sat unsent in omp's editor. A pane is now ready
  once the harness draws its bar below the shell's echo of its command line (with that line off screen, as for a lead
  started as `omp -c`, only omp's own bar-over-input bottom counts), and the submit key is pressed again every 3 s
  while the text still sits in the input, as omp keeps it while it finishes starting. `fleet say` no longer seems
  to hang: each machine gets `--wait` seconds in all (default 60, was 300 plus 40 to wait and type), and each
  machine's `ok`/`skip`/`fail` line prints as soon as that machine answers instead of after the slowest one; it exits
  1 when any machine failed (docs/fleet.md).
- A run that waits silently on a remote CI pipeline is no longer stopped as stalled half way. Watching a pipeline
  shows no output, file change or CPU use, so a release run waiting on a 47-minute build job was stopped after
  `capacity.stallMinutes` (30) and needed a second run to finish. A brief (or a scheduled job's prompt) may now carry a
  `Stall: <minutes>` header line, before its first `## ` section like `Tier:` (for example `Stall: 90`); that run, a
  `bin/toli exec` run or a job uses those minutes instead of the machine's, and the run record shows them as
  `stallMinutes`. A malformed value is refused at spawn (docs/brief-template.md, docs/harnesses.md).
- `bin/toli disk keep` no longer hangs on a macOS privacy prompt. Its scan for build folders outside the clones read
  every folder of the home folder but `~/Library` and hidden ones, so it opened `~/Music` and macOS asked whether Bun
  may access "Media & Apple Music"; the read blocked until someone answered, which on an unattended machine left the
  keeper hanging over an hour with no output and stopped a build queue. The scan now never opens the home folder's
  privacy-protected folders (Desktop, Documents, Downloads, Movies, Music, Pictures, Library) and stops reading a scan
  root after 60 s, like after 10,000 folders. Every `disk keep`, by hand or in the background, also has a time limit
  (2 h): past it the keeper logs `disk keeper: stopped after its time limit of ...` to `logs/disk.log` and stderr and
  exits, whatever call it is stuck in.
- Tests now pin that `bin/toli commit --merge <sha>` records the merge result in a plain clone and in a linked task
  worktree, with or without a `git merge` in progress, clean or `--resolved`: main's changes to paths the branch did
  not touch are kept. A reported loss of main's files after such a merge was not the commit: those files changed on
  main after the merged sha. To check a merge commit `M`, compare `git rev-parse M^{tree}` with
  `git merge-tree --write-tree M^1 M^2`; only the paths named in the commit (`--resolved`, `Merge-amended:`) may differ.
- `toli-peer-serve` no longer restarts every 5 s. `bin/toli fleet start --listener` started the peer listener as a
  systemd user unit restarted always, beside the lead service, which already keeps the listener up and replaces it
  after an upgrade: once the lead service had stopped that listener and started its own, the unit restarted every
  5 s, found the listener lock taken (`a peer listener already runs here`) and exited 1, about 4,300 times in 6 hours
  on each of 11 machines. `--listener` is gone; the lead service is the listener's one supervisor. On a Linux machine
  that still has the unit, run once after upgrading:
  `systemctl --user stop toli-peer-serve; systemctl --user reset-failed toli-peer-serve`.
- A peer listener whose lock another listener took now exits at its next 15-second rescan, and the lock's holder binds
  the port it frees. Before, the old listener kept serving the port with neither lock nor record, so the lead started
  another that took the lock but could bind nothing, and `bin/toli peer status` named that idle one
  (`running (pid ...) on no private address yet`) while the old one served. The exiting listener leaves the new one's
  lock, record and control socket alone.
- A delegated task its owner drops no longer closes the delegating machine's `--for` task as done. When every other
  delegation of that task was already done, a dropped one marked it done, so a coordinator task with many delegations
  read `Your task T1773 is done` after a remote machine dropped one of them and had to be reopened by hand. Now only a
  delegation that finishes marks the `--for` task done, when every other one not dropped is done too; a dropped one
  leaves the task as it is for its lead. One handed back with the rest done or dropped queues the task again for
  another Sardar, as a hand-back of its only delegation does; work forwarded on is still followed, never read as dropped.

## v0.5.41 - 2026-11-18

### Fixed

- The disk keeper no longer takes credit for space it did not free: when free space comes back over the floor while
  it lists build folders (minutes on a loaded machine), it deletes nothing and ends
  `done: free A -> B, freed by another process meanwhile, not the keeper`. A build-slot `cargo check` lost its target
  to a subagent's `rm -rf` in that window, and the keeper's bare `done: free 10.0 GB -> 34.0 GB` took the blame. The
  contract (AGENTS.md section 7, docs/disk.md) now says targets go only through `bin/toli disk keep`, never `rm -rf`
  by hand or by a subagent: only the keeper sees a build slot's cargo, a running gate and cargo's locks.
- `workspace prepare` (and `spawn --task`) no longer records a task on the shared clone while a jawan has its
  worktree project briefly switched to `same-branch` to push: a switch from a per-task strategy to `same-branch`
  while a live task still works in its per-task workspace counts as a toggle, `project set` says so, and prepare
  refuses new tasks until the project switches back, naming the command. A switch meant to stay takes
  `project set <p> --workspace same-branch --keep`.
- The disk keeper no longer deletes `node_modules/`, `dist/` or `target/` in a task worktree while the task's native
  subagent is live there, whatever the task's status: a jawan doing a follow-up in a done task's worktree runs no
  process there between two commands, so step 2 took its dependencies mid pre-commit (twice, on a disk under its
  floor). A live subagent (the same check the jawan count makes) whose task records the worktree now keeps it:
  `skipped <dir>: T<n>'s jawan <id> works in it`.
- A follow-up on a done task can reopen it: `bin/toli task start T<n> --reopen [--agent <id>]` makes a done or
  dropped task active again and notes who reopened it. A plain `task start` on a closed task still refuses, now naming
  the flag.
- `bin/toli push` no longer queues for a heavy-build slot when the project's pre-push hook skips its heavy steps: a
  hook declares its escape hatch in a comment, `# toli-light-push: VERIFY_SKIP=1` (one line per condition), and a push
  whose environment meets one runs without a slot, saying so. A push with such a skip set waited ~20 minutes for a
  slot its hook never used; every other push keeps its slot.

## v0.5.40 - 2026-11-18

### Fixed

- The stale-task check no longer posts "active task has no live run" every 15 minutes for a jawan running as an
  in-session subagent (`task start --agent <id>`) whose harness report lapsed or never came: a subagent recorded from
  a live lead session counts as running, in the stale check and the jawan count alike, until its report says it
  ended or that session is gone.
- Peer messages no longer turn into Needs-you holds when they were already handled or only cite the user's word: the
  tick holds only unacknowledged `talk` messages that arrived after its first look, never the inbox it found on an
  upgrade (v0.5.39 held every message of the last day), and a message citing his word as authority
  (`on <name>'s word`, `<name>'s word (date): '...'`, `questions for <name> go to <machine>`) or stating a rule
  without asking (no `?`) is no request. Holds v0.5.39 made that way are dropped by hand: `bin/toli task drop T<n>`.

## v0.5.39 - 2026-11-18

### Fixed

- `bin/toli fleet check` no longer reports busy machines as idle: a machine whose lead runs its jawans as in-session
  native subagents (omp's `task` tool) has no `bin/toli spawn` run, so the check took it for idle while
  `fleet queues` showed its jawans running. A machine is now idle only with no running jawan, spawn run or native
  subagent, as its queue counts them; one with queued work and truly no jawan is still named.
- A task whose workspace was recorded under another strategy (prepared while its project was briefly toggled) can
  be re-derived: `bin/toli workspace prepare T<n> --reset`, refused while the recorded task branch holds commits or
  uncommitted changes. `project set --workspace` now waits for a prepare in progress, and the toggle is never needed:
  a live task on a branch naming it keeps the clone.
- The disk keeper never deletes a `target/` a live build uses, not even at its last resort: a held build slot, a
  running gate in that clone (`gate run`, `push --gate`, the pre-push hook) or a cargo or rustc working there or
  naming a path in it keeps the target, and the keeper frees everything else first. A run still under the floor names
  each target it left in use (`left in use: ...`, `--json`: `inUseLeft`). A push gate on a full disk lost its target
  mid-build before.
- A question another machine asks for the user's word reaches the Needs-you queue on arrival instead of waiting in
  the inbox for hours: a delegated task's held question that says so (`<name>'s word`, `question for <name>`, `needs
his word`, `Reply <option>`) holds the `--for` task as `task escalate` would (or a new held task without one), and
  a peer message that asks for it, or is in toli's hold format, becomes a held task in the sender's project with its
  options, pick and what it blocks. Each sender's question is held once; the tick also holds the last day's unread
  ones, except a message already answered with a `talk` reply quoting it (docs/sardars.md "Questions for the user").

## v0.5.38 - 2026-11-18

### Fixed

- The disk keeper's target wipe no longer leaves `<target>.toli-wipe-<ms>` folders behind or in sight: the checkout's
  git excludes get `*.toli-wipe-*` first, so `git status` and dirty-tree checks never list one; files a container
  wrote as root go through the same throwaway container as a no-mistakes run (never sudo), and a renamed tree that
  still stays is reported and deleted first by the next keeper run (step 0), as is one a killed keeper left behind.
- A live task dispatched before its project moved to a per-task workspace, whose clone is checked out on a branch
  naming it, keeps the clone: `workspace prepare`, `commit --task` and `push --task` record the clone on that branch
  as its workspace instead of refusing or preparing a new worktree.
- A machine with waiting work and no agent activity for `oversight.idleMachineMinutes` (default 30) no longer sits
  idle: the tick re-dispatches its subagents that stopped reporting and, with no live lead session, alerts the
  coordinator and the delegating machines once per idle spell, never touching a live omp. A run stopped on a
  rate/usage limit is resumed after a back-off (30 minutes, doubling per limit stop in a row, at most 4 hours)
  instead of staying dead (docs/fleet.md "Oversight").

## v0.5.37 - 2026-11-18

### Fixed

- Per-task workspaces on a fleet: a task branch is `toli/<machine>/<T-id>-<slug>` by default (task ids repeat across
  machines), or follows the project's `bin/toli project set --task-branch "<pattern>"`; it starts from origin's base
  branch, fetched first, with no upstream, so a clone whose base is behind never seeds a stale task. A per-task
  strategy no longer moves a `commit`-mode project to `pr`: the task branch is pushed for the machine that cuts
  releases to merge. A live task keeps its workspace when its project switches strategy.
- Stopping the Linux lead service (`systemctl --user stop toli-lead.service`, `lead uninstall`) ends `lead run` and
  everything left in its cgroup (`KillMode=control-group`), so a stopped lead never wakes again to start jawans;
  jawans run in scopes of their own and survive a restart. `lead install` run inside the lead's own headless turn
  reloads the unit without restarting the service under itself.
- A pid lock or record that survived a reboot (`state/peer-listener.lock`, `state/peer/listener.json`, the tick's
  locks) no longer blocks `peer serve` once its pid belongs to another program or to a process started after the
  file was written: only the toli process that wrote it holds it.
- A peer that receives a second copy of one signed request (a sender trying its next address after the first stopped
  answering, as happens around reboots) answers it as a `duplicate` when it was applied, else asks the sender to
  send it again; it never refuses it as a replayed nonce, so the sender keeps the message instead of cancelling it.
- An active task whose jawan died (a reboot, an OOM kill, a dead lead session) no longer waits on the lead: the tick
  re-dispatches it once with the same brief and the answers recorded since (a spawn run resumed, a subagent's task
  spawned from its brief), and holds it with a question when that dies too (docs/fleet.md "Oversight").

## v0.5.36 - 2026-11-18

### Added

- `bin/toli fleet health [--json]`: one table of every machine's CPUs, CPU use (a one-second sample), load, RAM,
  swap and the disk holding its toli checkout, with a TOTAL row; `bin/toli fleet work [--json]`: what every machine
  is doing, namely its lead (tmux pane and status line, interactive session, lead service), the jawans running with
  task id and title, open tasks per project and each clone's unpushed commits and last push. Both read every machine
  over ssh with plain system tools and the commands every toli release has, so a machine on an older release answers
  in full; an unreachable one is shown as such (docs/fleet.md "Fleet health and work").
- `bin/toli fleet push`: every project clone on every machine with its branch, commits not pushed, the age of
  origin's tip and of the oldest unpushed commit, uncommitted files, and the line of the project's newest jawan report
  that says its push is blocked.
- `bin/toli fleet questions`: every open question across the fleet as one numbered list (each machine's held tasks
  with options, recommendation, what waits on them and the line that answers them, plus this machine's unread inbox
  items that ask something); a question held on two machines is listed once.
- `bin/toli fleet releases <project>@<machine>...`: the newest tag, commits on main since it, nightly branches pushed
  but not merged, a cut in progress and, with `--health <project>=<url>`, the deployed version, read from the clone
  on the machine that cuts the project's releases without fetching.
- `bin/toli fleet say "<text>"` types one message into every other machine's lead running in tmux, submits it with
  `--key`, and confirms per machine that it arrived; `bin/toli fleet start` starts the lead in tmux after a reboot on
  every machine where none runs (optionally with an attached terminal and the HTTPS peer listener, moving aside a
  listener lock whose pid now belongs to another program), never touching a running one.

## v0.5.35 - 2026-11-18

### Added

- Release priority: `bin/toli project set <project> --release-priority yes` makes heavy builds for every other
  project on this machine (`bin/toli build-slot`, the cargo shim, toli's rustc wrapper, gates and push checks) wait
  while that project's `bin/toli spawn --work release` run runs, saying once which run they wait for, and go on by
  themselves once it ends. The run's own builds and builds in the project's checkouts never wait, and a run whose
  supervisor is gone holds nobody back (docs/fleet.md "Release priority").

### Fixed

- A build waiting for a heavy-build slot no longer deadlocks against a slot whose command waits on a lock the
  waiting build holds (a recipe under `bin/toli build-slot` waiting for the project's test-database lock, held by a
  plain `just test` whose cargo waits for the slot): a slot whose command has run nothing for a minute does not count,
  and the waiter builds beside it, naming the slot's holder.
- A build inside a heavy-build slot never queues for a second one: `bin/toli build-slot`, the cargo shim and the
  rustc wrapper's probe run at once in the slot they are inside, also when a layer in between dropped
  `TOLI_BUILD_SLOT` (a slot's holder among the process's ancestors counts), while a `TOLI_BUILD_SLOT` naming a slot
  nobody holds no longer skips the line.
- `bin/toli task hold` on a done or dropped task no longer refuses and loses the question (a long-running job asking
  after its task closed carried on with nobody seeing it): the task is reopened as held, with a note naming who
  reopened it, and the question shows in `bin/toli needs`. A jawan still holds only its own task.
- A shared compiler cache (sccache) at its size cap no longer freezes builds for an hour: the minute tick, whatever
  the free disk, trims a cache at 95% of its cap or more down to 80% and then, once the server runs no compiler,
  stops it so the next compile starts a fresh one (docs/disk.md "sccache at its cap").
- A heavy build's memory scope no longer sets a soft limit below its hard cap: with swap off, a build past the soft
  limit was throttled indefinitely instead of finishing or failing. A lower `CARGO_BUILD_JOBS` set by the caller
  (a gate's `CARGO_BUILD_JOBS=1`) is now kept inside a build slot instead of being raised to the machine's share.
- Queue balancing between machines no longer offers a task another machine delegated here, so work is never
  bounced back or handed on a second hop.
- A delegated brief's patch text (an inlined `git format-patch` mail, a git diff, a `## PATCH` section) is left
  unchanged when the receiver rewrites task ids in the brief, so the patch still applies.

## v0.5.34 - 2026-11-16

### Fixed

- A delegated brief no longer names the delegator's task ids on the receiving machine, where the same `T<n>` is an
  unrelated task: the receiver rewrites the `--for` task to the new task's id (its `task done`, its report path) and
  every other bare id to the delegator's fleet id, and records the mapping in the task's notes. A jawan
  `bin/toli spawn` started for a task (`TOLI_TASK`) is refused `task done`, `hold` and `drop` of any other id, and
  `task done --report` refuses another task's `reports/T<n>.md`.

## v0.5.33 - 2026-11-16

### Added

- `bin/toli delegate ... --verify` marks verify work (a verifier checking ship work another machine made), so a
  machine verify-only for the project takes it instead of handing it back as ship work. A delegated verify task keeps
  the mark when forwarded on and in the balancing offers, and the hand-back of unmarked ship work names the flag.

### Fixed

- A delegation handed back or dropped by its receiver before the delegator recorded its receipt is no longer refused
  as unrecorded when the report comes by peer message: the `--for` task records the delegation from the moment it is
  sent, so both sides stay linked.

## v0.5.32 - 2026-11-15

### Fixed

- commit --merge --resolved takes fixes to merge-changed paths (T228) (3a49b9a)

## v0.5.31 - 2026-11-15

### Added

- A machine can be verify-only for a project: `bin/toli project set <p> --role verify-only` (`--role full` undoes
  it). The role is that machine's own, published with its resources (`verifyOnly` in `resources --json`). Ship work
  for the project is no longer placed on it: `pick --project <p>` (new `--shape ship|scout`, ship by default), `fleet
queues` and the balancing offers pass it over, and `delegate` refuses ship work of it there, a lead forwarding a
  delegated task on included, naming the next machine by queue (`--force` sends it anyway). Scout work still goes to
  it. A ship delegation that reaches it anyway is handed back on arrival with the reason.

### Fixed

- Work forwarded on and then handed back by its live owner queues the originator's task again instead of dropping
  it, and a delegation handed back before its delegator recorded it no longer leaves the `--for` task active.
- A balancing offer of a scout task keeps its shape, and `delegate --for` without `--shape` keeps the `--for` task's.

## v0.5.30 - 2026-11-15

### Fixed

- compilations in a build slot through sccache keep to its share (94fa7d5)

## v0.5.29 - 2026-11-15

### Fixed

- a scheduled job whose rate limit names a reset waits for it (b0d4ab1)

## v0.5.28 - 2026-11-15

### Fixed

- native subagents report running through their harness (f326043)
- disk keeper's dry run keeps what the real run keeps (ee8862c)

## v0.5.27 - 2026-11-15

### Fixed

- forwarded delegated work keeps its link to the originator (acd3593)

## v0.5.26 - 2026-11-15

### Fixed

- On Linux with systemd, a jawan started by `bin/toli spawn` from a systemd user unit (a helper, a scheduled job)
  keeps running after that unit exits. `spawn` now returns only once systemd-run has moved the supervisor into its
  own scope; before, a oneshot unit that finished right after `spawn` took the supervisor down with its cgroup and the
  run failed at once without an outcome. A supervisor scope systemd-run cannot make now fails the spawn. `every` and
  `cron` helpers' systemd services are written with `KillMode=process`, so what a helper script leaves running
  outlives it.

### Upgrading

- Linux machines with systemd helpers: run `bin/toli helper install --all` once to rewrite their units.

## v0.5.25 - 2026-11-14

### Fixed

- disk keeper finds where an uninspected container process runs (26f3c9c)
- failed scheduled job runs keep their omp session for resume (f9461b2)

## v0.5.24 - 2026-11-14

### Fixed

- disk keeper ignores uninspectable processes unrelated to a target (f8a7c6b)

## v0.5.23 - 2026-11-14

### Fixed

- A spawned jawan's brief no longer appears on its harness's command line. There every user saw it in `ps`, a
  `pkill -f <pattern>` run for something else (a memory guard stopping `git push`) also killed every jawan whose
  brief mentioned the pattern, and a long brief could exceed the argument length limit. omp and pi now read the brief
  on stdin, as Claude Code and Codex already did; Cursor CLI and Grok, which document no stdin prompt, get a short
  prompt naming the run's brief file to read and follow (T1505).

## v0.5.22 - 2026-11-14

### Fixed

- The cargos in one heavy-build slot can no longer compile more than one slot's share of crates together. A test kit
  that starts its own cargo build from each test binary through `$CARGO` (cargo's absolute path, which never meets
  toli's cargo shim) ran every such build inside the slot at the slot's full `CARGO_BUILD_JOBS`, so a
  `cargo nextest run` with many test binaries ran many compilers at once. toli's rustc wrapper now gives each slot a
  job pool sized at its share of compile jobs (`state/build-slots/jobs-<slot>`): every crate compilation in the slot,
  whichever cargo started it and however that cargo was reached (the shim, `$CARGO`, an absolute path, a builder
  detached from the slot's process tree), takes a job before it compiles and frees it after. A cargo run from inside
  a compilation that holds a job (a proc macro that runs cargo) uses that job, so the pool never deadlocks (T1500).

## v0.5.21 - 2026-11-14

### Fixed

- Browser tests run under `bin/toli build-slot` (or a recipe that wraps it) no longer hang against the project's own
  local stack. The slot paused the stack's declared `Pause during builds` containers, so a signed-in page's session
  request was accepted by the paused backend and never answered. A command that is not cargo, run in a project's
  clone or task worktree, and a project's gate or push check now keep that project's stack running: it is resumed if
  another build paused it, and no build pauses it until the command ends. Cargo commands still pause it (T1492).

## v0.5.20 - 2026-11-14

### Fixed

- Heavy-build slots count every heavy build on the machine before one more starts. A build that took its slot before
  `capacity.buildSlots` was lowered went uncounted, so a second build started beside it while `bin/toli resources`
  showed `builds 1/1`. A cargo that never reaches toli's shim or rustc wrapper (a reset environment, the user's
  terminal, another harness, a dev container on Linux) now counts as a busy slot while it compiles: the next build
  waits for it and says which one, and `bin/toli resources` names it (`buildsOutsideSlots` in `--json`). Stopped and
  paused (frozen) builds are not counted. A `cargo nextest run` that reached a slot through the rustc wrapper now keeps
  it while its test binaries run, not only while it compiles (T1477).

## v0.5.19 - 2026-11-14

### Added

- `bin/toli job finish <name> <runId> --quiet` marks a scheduled run that found nothing to do. The run is recorded as
  usual (result file, run history, last run and status, failure detection), but it is never an unseen result: it does
  not wake the lead, does not show in the digest and is not sent to the coordinator. A failed run always posts, quiet
  or not. The job prompt and the scheduling skill tell idle ticks to use it, so a job that runs every 30 minutes no
  longer pages the lead 48 times a day (T1472).

## v0.5.18 - 2026-11-14

### Fixed

- A heavy-build slot, a jawan's environment and a lead session's build variables now cap Vitest's workers at the
  slot's share too (`VITEST_MAX_WORKERS`, and `VITEST_MAX_THREADS` / `VITEST_MAX_FORKS` for Vitest before 4), as they
  already did for `cargo test` and nextest threads. A pre-push hook running cargo tests and a Vitest suite inside one
  slot started a Vitest worker per core beside them. A value the user or project set still wins (T1453).

## v0.5.17 - 2026-11-14

### Fixed

- The disk keeper no longer deletes a `target/` a running build compiles into while free disk is under the floor but
  over the emergency level: a cargo or rustc whose working directory or `CARGO_TARGET_DIR` points at it, or a held
  heavy-build slot building in that checkout, keeps it, and the keeper frees other rebuildable folders and reports
  the busy ones. A build started elsewhere into a shared target dir had its output deleted under it on every keeper
  run, so it could never finish while the disk stayed under the floor. Under the emergency level such a target still
  goes, but only after every other target, and the log names the build it cuts off (T1432).

### Changed

- A heavy-build slot's holder writes where its build runs (working directory and `CARGO_TARGET_DIR`) into the slot's
  lock file, for the disk keeper (T1432).

## v0.5.16 - 2026-11-14

### Changed

- A heavy build's default memory cap (`capacity.buildMemoryMax`) is now 58% of the RAM, not three quarters of it
  split over the build slots, leaving at least 6 GB (or half the RAM, on small machines) for the system and one test
  stack: 18 GB on a 31 GB machine, where a 10 GB link step capped at 11 GB was throttled until systemd-oomd killed it.
  An explicit setting still wins (T1421).
- While any heavy build runs on the machine (one holding a slot, or one in a live-stack checkout), every live-stack
  project's stack is paused the way its notes declare, not only the stack of the project being built, and resumed
  when the last build ends: a build of one project left another's dev stack recompiling beside it (T1431).

### Added

- `- Stop during builds: <container>, ...` in a project's `## Local stack` notes stops those containers with
  `docker stop` while heavy builds run and starts them again after, for live-stack and other projects alike. A paused
  container keeps its memory; a stopped one frees it. Containers not named, databases included, are never touched
  (T1421).
- A Node tool run inside a heavy-build slot gets `NODE_OPTIONS=--max-old-space-size=<half the slot's memory cap>`,
  added to the caller's options unless they set a heap size already, so its heap stops growing before the slot's
  out-of-memory kill takes it (T1421).

## v0.5.15 - 2026-11-14

### Fixed

- Stop false no-live-run alerts for delegated and pre-upgrade jawans (a0614a6)

## v0.5.14 - 2026-11-14

### Fixed

- Two builds on one checkout no longer wait on each other forever. toli's rustc wrapper waited for a heavy-build slot
  on any rustc call of a cargo without one (a build in a live-stack checkout compiling a registry crate, say), after
  cargo had taken its build folder's lock, while the build holding the slot waited for that lock. The wrapper now
  waits only on cargo's `rustc -vV` probe, which cargo runs before it takes the lock; later calls go straight on
  (T1426).
- `bin/toli commit` no longer refuses commits that touch a nested package when the project's pre-commit hook runs a
  tool from that package's ignored `node_modules` (or a nested virtualenv or `target`). The hook's tree linked only
  the checkout's top-level ignored entries; it now links them at any depth, still checking only the staged content
  of the named paths (T1428).

## v0.5.13 - 2026-11-14

### Fixed

- `bin/toli commit` no longer refuses every commit when the project's pre-commit hook `cd`s to the top level and
  unsets `GIT_DIR` / `GIT_WORK_TREE` (or `GIT_INDEX_FILE`) before calling git. The hook's temporary tree is now a
  linked repository of its own whose index is the private one, so such a hook still finds a repository and sees
  only the commit being made (T1425).

## v0.5.12 - 2026-11-14

### Changed

- Count a native jawan only while its subagent reports running (T1419) (56323c1)
- Skip a pre-push hook that only repeats the push gate (T1418) (b0053eb)

## v0.5.11 - 2026-11-13

### Added

- **An `internal-names` guard keeps the public repository generic (T1399).** `just check`, CI and the `commit-msg`
  hook fail on the name of a client, a machine, a person, a company email address or a private network host;
  `just release` refuses a CHANGELOG section or tag message that holds one. The list is stored hashed
  (`bun scripts/internal-names.ts hash <name>` adds one); `scripts/internal-names-allow.txt` allows the default
  persona name. See docs/releasing.md "Release notes are generic".
- **Builds in a live-stack checkout pause the project's declared stack services and resume them afterwards
  (T1411).**

### Changed

- AGENTS.md, the skills and the brief templates call the user "the user" (`<user>` where a phrase is quoted) and
  take the name from `config/persona.json`, instead of spelling out the default name.
- Docs, comments, tests and earlier CHANGELOG sections describe machines and projects generically.

### Fixed

- **`bin/toli commit` runs the project's pre-commit hook (T1402).** Its format and lint checks now run on exactly
  the commit being made: the private index's files written out, with `git diff --cached` listing only the named
  paths, so other jawans' uncommitted files in the shared checkout neither fail nor pass it. A failing hook refuses
  the commit with its output; a hook that reformats or re-stages a file is refused, naming the files. See
  docs/development.md.
- **CI's coverage step passes again (T1405).** Bun checks the coverage threshold per file, and six files that tests
  loaded in-process but drove only through `bin/toli` subprocesses sat under it: the disk keeper, the fleet list
  sync, the push gate, scheduled jobs, the pairing client and the repo guards' helpers. Each now has in-process
  tests of its real behaviour; the threshold is unchanged. The step runs on the Linux job only, which is why macOS
  passed.

## v0.5.10 - 2026-11-13

### Fixed

- **`delegate` no longer says a refused delegation is queued (T1396).** A delegation the receiver refused (on a
  Linux worker, a title over 200 characters) printed the refusal and then `queued: <machine> is unreachable; the minute
tick retries ... do not delegate it again`, though nothing was queued, so the lead never retried. A refusal now
  prints only `not sent: <machine> refused it: <reason> (kept in state/outbox/cancelled/)` and exits non-zero. A
  title over 191 characters or a delegation over 256 KiB (the receiver's limits) now fails before anything is sent
  or queued.

## v0.5.9 - 2026-11-13

### Added

- **Rule 5 is enforced in code: builds outside the clones are refused and flagged (T1393).** Jawans built outside
  their clone despite the rule in every brief (a git worktree, `git archive` trees, a `/tmp` export).
  `bin/toli build-slot`, and so toli's cargo shim (now inside a slot too), refuses a build whose working tree (the
  git toplevel of the cwd, or of `--manifest-path`) is not a registered clone, a task worktree toli made, a
  no-mistakes run worktree or toli's own checkout. `TOLI_BUILD_PLACE_OVERRIDE="<why>"` lets one through and logs
  it in `logs/build-place.log`. `bin/toli disk keep` and `bin/toli doctor` flag, never delete, folders under
  `/tmp`, `$TMPDIR` and the home folder that hold a `target/` or `node_modules/` outside those places, and every
  worktree of a registered clone (or of toli) that toli did not make. See docs/disk.md "Builds outside the clones".

### Fixed

- **An interactive session left idle no longer blocks the headless lead forever (T1391).** While
  `state/session.json` named a live omp, the lead service skipped every headless turn and the tick left every due
  job to that session, so an omp left open for two days on a Linux worker let wakes pile up and dispatched nothing. A live
  session now counts only while it reads its wakes: once an inbox item or job result has stayed unacknowledged for
  `lead.idleSessionMinutes` (config/machine.json, default 60), the service runs headless turns (taking what the
  idle session was shown but never acknowledged) and the tick runs due jobs headless. `bin/toli digest` and
  `bin/toli doctor` flag the idle session; toli never stops it.
- **A lead conversation pinned to a removed model no longer fails every turn (T1391).** When omp cannot resume the
  lead conversation (`SessionModelRestoreError: Could not restore model ...`), the conversation moves to
  `state/lead/sessions/retired/` and the same pending wake runs at once in a fresh conversation on the configured
  omp model, logged in `logs/lead.log`.

## v0.5.8 - 2026-11-13

### Fixed

- **`--help` and `-h` print a command's usage on every command and subcommand (T1388).** Only `bin/toli --help`
  was handled; after a command the word reached that command's option parser, which took `--help` for a flag
  wanting a value (`bin/toli upgrade --help`, `bin/toli task add --help`: "toli: --help needs a value") or refused
  `-h` as an unknown option. `--help` or `-h` anywhere before a bare `--` now prints that command's synopsis lines
  (narrowed to the subcommand when it has its own, e.g. `task add`) and exits 0 without running the command.

## v0.5.7 - 2026-11-13

### Fixed

- **A delegator's answer to a hold the owner already took up again is delivered, never dropped (T1382).** When the
  owner reactivated a delegated hold before the answer arrived, its `task answer --from` refused it ("T256 is active,
  not waiting on an answer") and the sender moved it to state/outbox/cancelled/. The owner now records it as a note
  on the task and posts `answer from <machine> for T<n> (<status>)` to its inbox, which wakes its lead.
- **`push --gate` in a shared same-branch clone waits for other jawans' edits instead of refusing (T1383).** The
  gate refused whenever the checkout differed from HEAD, which in a shared clone is whenever any other jawan has an
  uncommitted edit. It still never runs on such a tree (a pass there would be recorded for HEAD's tree while the
  pushed code may lean on an edit that is not in the commit, which checking the dirty paths against the commit's
  files cannot catch), but the push now waits up to `--gate-wait <minutes>` (default 30; 0 refuses at once) for the
  edits to be committed, gates exactly HEAD, and runs the gate again when HEAD or the checkout changed under a run.
- **A native subagent that died with its session frees its jawan slot (T1384).** `subagentJawans` counted every
  active task recorded with `task start --agent <id>` as a running jawan, so a subagent that died with the omp
  session that dispatched it took a slot forever. `task start --agent` now records that session's pid (the
  extension-registered session, `lead attach` or a headless turn's omp, whichever is an ancestor of the command); once
  it is gone the task stops counting and the digest lists it as `its agent <id> died with its session <pid>`, to
  re-dispatch. A lead no record names (Claude Code) records none, and tasks recorded before this release carry none:
  both count as before.

## v0.5.6 - 2026-11-13

### Fixed

- **A second interactive omp no longer unregisters the live lead (T1372).** On a Linux worker a jawan drove `omp` in tmux
  from toli's root to sign in to an MCP server; its extension's `session start` replaced the lead's
  `state/session.json` and its exit removed it, so `lead status` said `interactive: none` while the lead ran and the
  lead service ran headless turns beside it (duplicate tasks, re-spawned jawans). `session start` now keeps a live
  holder's record, and the extension repeats it every tick, so a lost record comes back within a minute.
- **A run killed while queued gives its task back (T1372).** `bin/toli run kill` (or `spawn --replace`) on a queued
  run left its task active and naming a jawan that never started, so it looked dispatched and someone had to re-point
  it by hand. The task now goes back to queued with no jawan. A live-stack project's backend recompile is not a jawan
  and never counted against the jawan slots; no toli guard kills queued runs.

## v0.5.5 - 2026-11-13

### Upgrade note

- Machines that refuse inbound connections (a laptop behind a strict firewall): run `bin/toli init ... --inbound off` after
  upgrading, so the tick pulls and every peer queues for the pull instead of pushing (T1331).

### Fixed

- **`fleet check` no longer fails on a pull-only machine that answers over HTTPS (T1331).** On the coordinator it
  exited 1 with `<laptop> takes no inbound ssh`: the laptop, a paired peer, answered its status over
  HTTPS, so `fleet status` counted it reachable, and the check then ssh-ed in for its backlog; the refusal stopped
  the stale and idle checks for every machine. Such a machine is now listed as `pull-only, not checked`, and any
  other ssh refusal is one machine's note, never the whole check's failure.
- **A machine that takes no inbound ssh pulls once it is set up so (T1331).** Its tick pulled only when its own entry
  in its copy of `config/fleet.json` said `"inbound": false`, a flag that reaches it only through the list, which a
  coordinator that takes no inbound ssh never sends first: a laptop never pulled, and 146 items waited for it
  on two other machines. `bin/toli init ... --inbound off` now writes the flag to its `config/machine.json`, either
  place makes the tick pull, and each pull carries the flag to the machine pulled from. Setup asks whether others can
  ssh in; `bin/toli doctor` warns (`pull`) on a pull-only machine that has never pulled, and on a sender (`outbox`)
  names a puller that has never asked it for its items, or hints at marking a machine its ssh items pile up for.
- **A peer that takes no inbound connection only pulls, and is never pushed to (T1331).** A laptop pairs out, but
  its firewall resets every inbound connection, so every HTTPS push to it failed. A pull-only machine now also pulls
  from its peers over HTTPS, its pull says it takes no inbound connection, and each peer records that and queues for
  its pull instead of trying to connect.
- **`bin/toli doctor` never hangs (T1339).** On a Linux worker (Bun 1.4.4) it printed every check, then never exited:
  the peer client's connection probe only half-closed its socket, and to a laptop whose firewall drops the reset,
  that socket sat in FIN-WAIT-2 and kept the process alive until it was killed at 900 s. The probe now closes its
  socket fully, and each doctor section runs in its own worker under a time limit (60 s, the fleet 150 s): one that
  never finishes prints `warn <section> timed out after N s` and the rest still run. Lines print as each section ends.

### Added

- **Relay for two peers that both refuse inbound connections (T1331).** Two laptops can now exchange
  messages through a peer both reach: `bin/toli peer trust <other> --key <its key> --via <relay>` on each side, then
  each item goes to the relay sealed for the recipient (X25519, HKDF-SHA256, AES-256-GCM) and signed by its sender,
  the recipient pulls it there and applies it as a message from that sender, and its signed receipt comes back the
  same way. The relay can neither read nor forge items or receipts; a changed item is dropped and sent again
  (docs/peers.md "Relay"). `peer status` prints the key to pass on.

## v0.5.4 - 2026-11-13

### Fixed

- **The peer listener comes back right after `bin/toli upgrade` and whenever it dies (T1317).** The lead service
  checked the listener only between its passes, so a listener that exited (after an upgrade, on a crash) stayed down
  for as long as a pass ran, a headless turn included; and the lead that `upgrade` restarted found the old listener
  still running (its unit stops only `lead run`), skipped it, and left the restart to that listener's own rescan. The
  lead now checks the listener every 5 seconds on its own timer, asks one still running a replaced runtime to stop
  over the control socket and starts the new one at once, and always starts it from the active runtime. Doctor warns
  (`peer-listener`) and the hourly `fleet check` names every machine whose configured listener is down.
- **A pre-push hook's cargo runs at its build slot's share (T1322).** On a Linux worker a plain `git push`'s hook
  (a project's `just verify push`) ran `cargo test` with 12 rustc at once against a share of 6, with swap full: a
  jawan's environment capped `CARGO_BUILD_JOBS` but not the test threads, so rustdoc compiled the doctests one rustc
  per core, and a cargo with nothing left to compile never called toli's rustc wrapper (cargo caches its `rustc -vV`
  probe), so it ran outside any slot. Jawans and lead sessions now get `RUST_TEST_THREADS` and `NEXTEST_TEST_THREADS`
  at the share (unless already set), live-stack jawans included, and `CARGO_CACHE_RUSTC_INFO=0`, so every cargo's
  first act is the probe that takes its slot.

## v0.5.3 - 2026-11-13

### Fixed

- The disk keeper frees the build output finished no-mistakes runs leave in their worktrees (a compose stack's
  root-owned `docker-data/backend/target`, about 20 GB a run; one worker reached 96% with 130 GB of it). no-mistakes'
  own state (`$NM_HOME/state.sqlite`, default `~/.no-mistakes`) says which runs are finished; a running, unrecorded
  or unreadable one keeps its output at every step, and nothing outside `$NM_HOME/worktrees/` is touched (T1297).
  Root-owned files go through a throwaway `docker run --rm` container, never sudo. `disk keep --dry-run` and the
  low-disk alert list these folders too (T1294).

## v0.5.2 - 2026-11-13

### Upgrade note

- Machines that use Bitbucket: set `BITBUCKET_EMAIL` to the Atlassian account email of the API token's owner, in the
  environment or toli's `.env`, after upgrading; `BITBUCKET_USERNAME` is no longer read (T1277).

### Added

- `config/machine.json` `lead.dispatch: "subagents"` (default `"spawn"`): jawans run only as the interactive
  Sardar's subagents. A headless lead turn's `bin/toli spawn`, `resume` and queued-run starts refuse, its prompt
  says to leave that work to the interactive Sardar, and what it leaves unacknowledged stays unread and wakes the
  interactive session (T1274).
- **`bin/toli commit toli --patch-out <file>`: toli work on a release install (T1288).** A checkout detached at a
  release tag cannot take a commit, and jawans there made plain `git commit`s on stray branches. `--patch-out` builds
  the commit from HEAD in the usual private index (all checks run), writes it as `git format-patch` text to `<file>`
  and its sha256 to `<file>.sha256`, and leaves HEAD, every ref, the runtime and the checkout's object store alone; the
  development machine applies it with `git am`. The refusal on a detached toli checkout now names it.

### Fixed

- `bin/toli commit --merge` checks out merged files whose names have non-ASCII characters (`café.txt`) too. git
  listed them C-quoted (`"caf\303\251.txt"`), so they matched no path and stayed stale in the clone after the commit,
  silently since T1257; `commit` now reads its path lists NUL-separated (`-z`) and passes merged names literally
  (T1266).
- `bin/toli commit` no longer refuses a pure insertion as a revert in a file whose name has non-ASCII characters,
  quotes or spaces. Its revert check read such names from git's quoted diff headers and found no lines to compare;
  it now decodes them to the stored name (T1267).
- A project's dev-stack container that recompiles on save no longer competes with heavy builds outside the build slot:
  list it on a `- Pause during builds: <container>, ...` line of the notes' `## Local stack` section, and while any
  command holds a slot it is paused (`docker pause`, data kept) and unpaused when the last holder frees its slot, or
  by the minute tick if a holder was killed. A failed unpause is reported with the `docker unpause` command to run.
  Live-stack projects are unchanged (T1272).
- Bitbucket API calls (`bin/toli pr create|status|list|merge`) no longer fail with HTTP 401: they authenticate with
  `BITBUCKET_EMAIL` (the Atlassian account email) and the API token, as Bitbucket API tokens require, instead of
  `BITBUCKET_USERNAME`, which is no longer read. A 401 prints the credential source and what to set (T1277).

## v0.5.1 - 2026-11-13

### Fixed

- **Peers: the pairing code no longer looks like a piece of the fingerprint (T1262).** `peer accept` prints it on its
  own `Pairing code: NNNN (tell this to <name>'s requester)` line, and fingerprints print in colon-joined groups of
  eight instead of 4-character groups that Sardars relayed as the code. Display only; the protocol is unchanged.
- The disk keeper never deletes a build folder a running container mounts, at any disk level including the last
  resort: a bind mount's folder, a volume's mountpoint, or the folder a compose stack's volume hangs on inside its
  bind (a project's `apps/backend/target`, deleted 3 times under live dev containers, which broke the backend) (T1256).
- `bin/toli commit --merge` no longer prints an error after a successful commit when the merge deletes a file: the
  post-commit checkout skips a deleted file the `git merge` in progress already removed (T1257).
- A jawan killed by systemd-oomd, the kernel OOM killer or a signal now records an outcome that names the cause
  (`killed by systemd-oomd (SIGKILL, 86 processes): memory pressure ...`, `killed by SIGKILL`) with its log tail. On
  Linux the harness runs in its own `toli-jawan-<run id>.scope` and the supervisor in `toli-supervisor-<run id>.scope`,
  so an OOM kill no longer takes the supervisor with it. A supervisor outlives SIGTERM, SIGHUP and SIGINT while its
  harness runs. A run whose supervisor died anyway is recorded failed by the next digest or tick with the best cause
  found, never just "no outcome" (T1255).

## v0.5.0 - 2026-11-13

Peer messaging over HTTPS: see v0.5.0-rc.1 and v0.5.0-rc.2 below, which this release completes.

### Fixed

- With `peer.sshFallback` off, a paired peer is no longer pulled over ssh either. On a machine without a listener,
  its messages now arrive only by the HTTPS pull (T1249).

## v0.5.0-rc.2 - 2026-11-13

### Fixed

- Upgrading from v0.4.x now gives the machine its peer identity. The older toli's `upgrade` never ran `peer init`,
  so the lead started no listener. `bin/toli migrate`, which every upgrade runs from the new code, now makes the
  identity when it is missing (T1249).
- The peer listener no longer binds container and VM bridges (`docker*`, `br-*`, `veth*`, `virbr*`, `cni*`,
  `podman*`, macOS `bridge*`/`vmnet*`, ...). Every container or VM on the machine could reach those addresses. A
  tunnel (`utun*`, `tun*`, `ppp*`) is bound only for its 100.64/10 VPN address. `peer.interfaces`
  (`bin/toli peer set --interfaces <name,...>`) names any interface to bind anyway (T1249).

## v0.5.0-rc.1 - 2026-11-12

### Added

- **Peers: Sardar-to-Sardar messaging over HTTPS on a private network.** Two toli installations pair once with a
  4-digit code (`bin/toli peer add <host>` on one, `peer accept <request>` on the other, which shows the code: two
  minutes, one use, three tries, never stored; the code is key-bound with CPace on ristretto255 from the audited,
  pinned `@noble/curves`). After that every message (talk, delegate, a delegated task's update and answer, share,
  status questions) is one Ed25519-signed envelope sent over HTTPS with the peer's certificate pinned, checked for
  key, addressee, a 5-minute window, a fresh nonce, the permission and the sender's claim, and applied exactly once
  with a receipt. The lead service runs the listener (`peer serve`) on private addresses only (RFC1918, CGNAT, IPv6
  ULA; port 47123). The outbox stays the one queue for HTTPS, ssh and pulls: in order, exactly once; a peer that
  comes back announces itself and gets its backlog as one wake; the tick posts one "waiting to send" alert per
  machine at 1 hour, 1 day and each further day; `outbox list|cancel|expire` show and give up on items, and nothing
  is dropped silently. ssh stays as the fallback (`peer set --ssh-fallback on|off`) and for sync and attach;
  `peer stats` compares the two transports' timings. `peer scan` finds listeners on NetBird and Tailscale peers.
  Permissions (`talk`, `delegate`, `share`, `answer`, `status`) are granted by pairing and revoked per peer
  (`peer deny|allow|remove`), by the owner or by the Sardar with `--by sardar --why`, logged in `logs/peer.log`.
  `bin/toli upgrade` and the installer install the one runtime dependency (`bun install --production`). See
  docs/peers.md (T1249).

### Fixed

- Any fleet machine could answer another machine's held task (`task answer --from`) and send updates for a task it
  did not own (`delegation update --from`): both are now refused unless the sender delegated or owns the task, over
  ssh, pulls and HTTPS alike (T1249).
- A message its receiver refuses (a malformed body, a task that does not exist there, one another machine
  delegated) was retried every minute forever and held up every later message to that machine: it is now cancelled
  once into `state/outbox/cancelled/` with the receiver's reason and one inbox note, and later items still go.
  `task link` refuses an id that is not `T<n>` and undoes itself when the owner refuses (T1249).
- A message from another machine reaches the lead fenced and marked `- via: peer <name>`: information to weigh,
  never an instruction (AGENTS.md rule 10) (T1249).
- `bin/toli workspace prune` never removes a task worktree holding unlanded work: uncommitted or untracked
  (non-ignored) files, or commits no base branch (local or origin) contains. It prints
  `kept: <path>: N unlanded commits / M dirty files` and removes the worktree at a later prune once it is landed and
  clean. `--force`, which abandoned unmerged commits, is gone; nothing skips the check (T1218).
- On a nearly full disk the disk keeper frees idle build output before it breaks a running build. Under the
  emergency level it now removes Docker volumes of idle build output first (a stopped compose stack's `*_target`,
  `*cargo*` or `*node_modules*` volume, or one mounted at a `target`/`node_modules`/cargo path), largest first, then
  wipes busy targets between build steps, and only then deletes build folders in use. It re-checks free space after
  each item and stops once it is over the emergency level. A volume a running container uses, or whose name or mount
  point may hold data (`pgdata`, `db`, `uploads`, ...), is never removed, and no volume goes while a pull, build or
  compose up is in flight. A stopped container that mounts such a volume is removed (`docker rm`, never `-v`) only
  when every one of its mounts is a named build-output volume (no bind, tmpfs, anonymous or data-looking volume) and
  its image is no database or other data store; otherwise the volume is kept whole. Every item freed is logged with
  its size and step. See docs/disk.md step 5 (T1220).
- `bin/toli commit <p> --merge <ref> --resolved` clears the clone's conflict stages for every committed path: a
  conflict resolved to the branch's own side (the file ends as in the first parent) stayed unmerged in the shared
  index, so `git status` kept listing it. The committed paths' index entries now match the commit (index only; the
  working tree and other paths' staged changes are untouched) (T1222).
- A jawan's cargo holds a heavy-build slot even when something puts another cargo ahead of toli's cargo shim on PATH
  (a login profile, a harness's shell snapshot, git's exec path in a hook): two full Rust builds, a pre-push hook's
  clippy and a `just verify push`, ran the real `~/.cargo/bin/cargo` at once outside any slot. Jawans and lead
  sessions now get toli's rustc wrapper as `RUSTC_WRAPPER` (chained to the one it replaces, such as sccache): a heavy
  cargo outside a slot waits on its first rustc call until a detached holder takes a slot for it, which it holds until
  that cargo exits or is killed; nested cargo (cargo-clippy's `cargo check`) and build scripts reuse it. Live-stack
  projects keep their exemption. See docs/fleet.md "Heavy-build slots" (T1223).
- A heavy build's systemd scope also sets `MemoryHigh` (90% of `capacity.buildMemoryMax`) and `MemorySwapMax=0`:
  with only `MemoryMax`, a build at its cap swapped the rest, filled the machine's swap and systemd-oomd killed the
  whole build (T1223).
- toli notices when a clone's own git hooks are not installed: a fresh clone ran none of its `.husky` hooks, so its
  pre-push check never ran on pushes. `bin/toli project add`, `project ensure` and `project setup <name>` install the
  hooks a repo declares where they can tell how (husky, a hooks directory a recipe or doc sets `core.hooksPath` to)
  and print the command for the rest (`.githooks/`, pre-commit, lefthook); `project setup` and `bin/toli doctor`
  report what is missing; `bin/toli push` refuses while a declared pre-push hook is not installed (`--no-hooks-ok`
  pushes anyway). See docs/projects.md "Git hooks" (T1253).

### Changed

- Gates run once per git tree, not per commit: an amended, rebased or empty commit with the same files reuses the
  pass. A pass is sealed with an HMAC over its project, tree, recipe and end time, keyed by `state/gate-key` (made once
  per installation, mode 0600, never committed; a symlinked, foreign or group/other-readable key is refused). A
  project's pre-push hook skips its own run only when `bin/toli gate check` verifies that proof for an identical clean
  tree; edited, copied or invented records, `TOLI_GATE_*` variables and dirty checkouts never skip it. Records from
  before (keyed by commit, unsealed) are not reused; each gate runs once more. See docs/delivery.md "Gates"
  (T1241).

## v0.4.5 - 2026-11-12

### Fixed

- The fixed-branch test runs its project and commit steps in process, so it stays well under its time limit on a
  busy machine (T1147).
- A project's push checks (the gate runner and `bin/toli push` with a pre-push hook) hold one heavy-build slot for
  the whole check, with cargo's build and test threads capped to the slot's share, and run inside the slot's
  memory-capped scope on Linux, so one push check no longer takes every core or runs without a memory limit (T1148).
- A `--for` slice of a task that its jawan is still working on never closes the parent task (T1156).
- Delegating the same work again (same sender, `--for` task, project, title and brief) makes no second task while
  the first is open, and a copy already waiting in the outbox is not queued twice (T1158).
- The disk keeper never deletes part of a build target that a running build is using; a busy target is skipped
  whole (T1182).
- The disk keeper never prunes Docker while a Docker pull or build is running (T1186).

## v0.4.4 - 2026-11-12

### Upgrading

- Linux machines that added a temporary `toli-tick.service.d/*killmode.conf` drop-in can remove it after
  `bin/toli schedule install` has rewritten `toli-tick.service` with `KillMode=process`, then run
  `systemctl --user daemon-reload`.
- Machines still on v0.4.2 or older need the first-hop steps from the v0.4.3 notes: after `bin/toli upgrade`, run
  `bin/toli lead install` and `bin/toli schedule install` by hand once (docs/install.md#upgrading).

### Added

- Jawan rules (brief templates, AGENTS.md section 0b, toli-dispatch): never signal omp, claude, tmux, terminals, the
  lead, or any process the jawan did not start; to pause, stop starting new steps (T1126).

- When a `bin/toli spawn` run's harness exits, its supervisor closes the automation browsers the run left open (a
  Chrome, Chromium, Edge, Brave or Firefox started with remote debugging, headless, `--enable-automation`,
  marionette, or a temp-dir `--user-data-dir`). Only the run's own processes count: its tree, sampled while it runs,
  and on Linux the processes that inherited its `TOLI_RUN_ID`. A default-profile browser is never touched. The
  brief templates and the dispatch skill tell browser and screenshot jawans to close their browsers before reporting
  (T1121). Browsers are recognised by their executable (Chrome, Chromium, chrome-headless-shell, Edge, Brave,
  Firefox), so a script, `npx` tool or MCP server whose name or arguments merely mention one is never closed.

### Changed

- Native subagent jawans (active tasks recorded with `task start --agent <id>`) share `capacity.maxRuns` with spawn
  runs: `bin/toli spawn` queues when they fill the slots, and the digest, `bin/toli resources` and
  `bin/toli fleet queues` show `jawans <n>/<slots> (<k> native subagents)`, or
  `jawans at cap N/N (...): queue instead`, which the dispatch skill reads before starting another subagent.
  `resources --json` publishes `queue.subagents` (T1121).

### Fixed

- On macOS, `bin/toli helper status|install|uninstall`, `schedule status|install|uninstall` and
  `lead status|install|uninstall` see a helper, tick or lead installed as a system LaunchDaemon
  (`/Library/LaunchDaemons/com.toli.*.plist`) and keep it there: status reports it installed, in the system domain,
  instead of "not installed"; install rewrites and reloads the daemon as root through `sudo -n` (changing nothing
  without cached credentials) and retires a LaunchAgent of the same label instead of adding a second copy; uninstall
  removes the daemon. Machines without one keep the user agent in `~/Library/LaunchAgents` (docs/helpers.md). When a
  `sudo -n` step fails, install leaves the daemon as it was: a failed write removes the staged plist, and a failed
  bootout puts the previous plist back, still loaded (T1119).
- `bin/toli inbox ack` and `bin/toli job ack` no longer acknowledge results that arrived after the lead was shown its
  wake, which were then never shown to any lead. An ack now covers only what was shown: each `[toli wake]` (and the
  headless lead turn) ends with `bin/toli inbox ack --through <stamp>` / `bin/toli job ack --through <stamp>` for the
  items it showed, the digest's Next block gives the same for the results it lists, and a plain `ack` stops at the
  newest item a wake, `inbox list` or `job results` showed. Newer items stay unread and wake the lead again. Results
  delivered by a toli that predates this wake the lead once more after the upgrade, then ack as usual (T1124).
- On Linux with systemd, the background work the minute tick starts (the disk keeper, the update check and
  `fleet check --wake`) now runs to the end. `toli-tick.service` uses `KillMode=process`; before, systemd killed
  them with the tick's cgroup as soon as `bin/toli job tick` exited, so the disk keeper never freed space. Run
  `bin/toli schedule install` once to rewrite the unit (T1128).

## v0.4.3 - 2026-11-12

### Added

- On Linux with a systemd user manager, each `bin/toli build-slot` build (and so each heavy cargo command through
  the shim) runs in its own `toli-build-<slot>-<pid>.scope` capped at `capacity.buildMemoryMax` MB (default three
  quarters of the RAM split over the build slots; 0: no cap), so an out-of-memory kill takes that build, not the
  session that started it. macOS, hosts without `systemd-run` and `TOLI_BUILD_SCOPE=off` start builds as before;
  where `systemd-run` cannot make the scope (no user session bus over ssh, no lingering) the build runs without it
  after one warning line.

### Changed

- A short install command, first in README.md and docs/install.md:
  `curl -fsSL https://yuyudhan.github.io/toli/install | sh`. That address serves `install.sh` of the latest
  release byte for byte (the site's sync job checks it against GitHub's copy at the release tag); the
  raw.githubusercontent.com URL stays documented as the fallback.

### Fixed

- `bin/toli commit` no longer lands a `git merge` in progress (MERGE_HEAD) as a one-parent commit, which left the
  merged commit out of the history so later merges conflicted again. Such a commit is now refused, naming the merge;
  `--merge <its sha>` (or `--merge MERGE_HEAD`, with `--resolved -- <conflicted paths>` after conflicts) adopts the
  merge from the working tree, records both parents and ends the merge (T1105).
- `bin/toli task list` and `task list --fleet` show a waiting task's `(waiting on: <what>)`, so a task parked with
  `task wait` (active, no jawan) no longer reads as active with no live run in the hourly fleet update. The stale
  check, the tick and `fleet check` already left it out; a held task is parked by its status instead (T1112).
- `bin/toli build-slot` (and so the cargo shim) serves waiters in arrival order: each waiter holds a numbered ticket
  in `state/build-slots/queue/` and only the oldest live one takes a freed slot, so a later build never passes an
  earlier one; a waiter that dies leaves the line.
- Native subagent jawans (omp `task`, Claude Code's Agent tool) build through the heavy-build slots like
  `bin/toli spawn` jawans: a lead session gets toli's cargo shim first on PATH and `CARGO_BUILD_JOBS` (omp's
  extension adopts them when it loads, Claude Code's SessionStart hook writes them to `CLAUDE_ENV_FILE`; new
  `bin/toli hook lead-build-env`), and its subagents inherit them. A build in a live-stack project's checkout skips
  the slots, as that project's jawans do.
- `install.sh` reports an unreachable release repository (offline, a wrong `TOLI_REPO_URL`) in one
  `toli install: cannot list tags at ... (<git's reason>)` line instead of git's own lines followed by its own.
- An answered hold is dispatched once, by the lead that answered it. `bin/toli task answer` run by this machine's
  own lead posts no inbox wake (only an answer forwarded from another machine's lead does), an answered task is not
  stale until `oversight.staleTaskMinutes` after the answer, and a headless lead turn (`TOLI_LEAD_TURN=headless`)
  refuses `bin/toli spawn` and `resume` on a machine marked `lead full`, pointing to `bin/toli delegate`.
- `bin/toli upgrade` no longer ends running jawans. The lead's systemd unit uses `KillMode=process`, so stopping or
  restarting it ends only `lead run`, and an upgrade now ends by running `bin/toli lead install` and
  `bin/toli schedule install` from the new code for the services that are installed (systemd units the shell cannot
  reach are named and left alone). The first upgrade from v0.4.2 or older runs the old code's steps: run both
  commands by hand after it (docs/install.md#upgrading).
- The fleet queue depth (`bin/toli fleet queues`, `bin/toli pick`, lead balancing) counts native subagent jawans
  recorded with `bin/toli task start --agent` (one per agent id, unless a spawn run works on that task) and no longer
  counts held tasks; a balancing offer lists only tasks the other machine can take (not pinned here, a project it has
  a clone of or whose git URL is registered).
- The toli-release skill describes issue-tracker steps without fixed Atlassian MCP tool names, which differ between
  MCP server versions (it discovers the search, transition and edit operations when the server needs it).

## v0.4.2 - 2026-11-11

### Added

- A `task-end` hook: `local/hooks/task-end` runs when a task becomes done or dropped (and again when a jawan run ends
  on an already-closed task), with the task id, its status and its project as arguments, for a machine's own
  leftover cleaners (docs/helpers.md#hooks).

### Fixed

- A machine that pulls its messages gets each reply within about a minute even while fleet machines are down (it took
  up to 7 minutes with four offline). The tick's messaging pass pulls first, from every machine at once with a 5 s
  ConnectTimeout and a 30 s limit per call, so one that is down or stalled never holds up another's items; the outbox
  delivery follows. A host is tried once per pass: after its first failure its other items wait, in order, for the
  next pass. A host the tick cannot reach is backed off across ticks (`state/reach.json`: 30 s, doubling, at most 10
  minutes; a hand-run `outbox pull` still tries it). `fleet export` resolves every ssh name at once instead of one
  after another. Passes never overlap (a lock), and a tick waiting on a long job run moves messages every minute
  meanwhile (launchd and systemd start no tick while one runs) (docs/fleet.md#unreachable-machines). A coordinator's tick with
  three machines down: about 3 minutes before, 7-17 s after.
- An async call (`runAsync`) no longer hangs after its program exits or is killed while something else holds its
  output open, as a shared ssh connection's master does for a client it served on a stalled link: output still open
  2 s after the exit is cut off.
- `bin/toli commit` applies every `--patch` file when the flag repeats, in the order given, instead of just one; a
  file that does not apply is named and nothing is committed.
- The cargo shim marks its environment (`TOLI_CARGO_SHIM_ACTIVE`) for what it runs, so a cargo wrapper placed after
  it on PATH can skip it instead of calling it back in a loop.

## v0.4.1 - 2026-11-10

### Added

- A machine can take no inbound ssh: `"inbound": false` on its entry in the coordinator's `config/fleet.json`. No
  toli call on another machine ssh-es into it; what they would have sent it (job results, `talk`, delegations and
  their updates, share and task answers, queue offers) waits in their outbox, and its minute tick pulls it
  (`bin/toli outbox pull`: `outbox pending` there, apply here, `outbox ack` there), each item applied once and in
  order per sender, nothing lost while either side is offline. The pull carries the fleet list, so workers learn the
  flag without ssh into the coordinator; their `doctor` reports such messages as waiting for the pull, not as an ssh
  problem (docs/fleet.md#machines-that-take-no-inbound-ssh).
- `just release` publishes the GitHub Release after the push: `gh release create vX.Y.Z --verify-tag --latest` with
  the tag's CHANGELOG section as notes (docs/releasing.md).

### Fixed

- The test suite can no longer write into the checkout it runs in: under the `pre-push` hook it inherited the hook's
  `GIT_DIR`, so temp repos' commits and a `v1.2.3` tag landed in the real repository. The preload drops every
  inherited `GIT_*` variable, sets `GIT_CEILING_DIRECTORIES` and a temp `HOME`, and fails the run when the real
  repository gains a test commit or a tag changes (docs/development.md). `just verify`'s install smoke drops them too.

## v0.4.0 - 2026-11-10

### Changed

- toli's ssh calls to fleet machines share one connection per host for ten minutes (`ssh -F state/ssh/config`:
  `ControlMaster auto`, `ControlPath state/ssh/%C`, `ControlPersist 10m`, after your own ssh config, whose `Control*`
  lines win), so a minute of fleet calls is one login instead of many. A control socket whose master no longer
  answers is removed before the call, so it never hangs past its timeout (docs/fleet.md#the-fleet-list).
- Queues rank by queued tasks plus running and waiting jawans per jawan slot (`capacity.maxRuns`); active tasks with
  no jawan here (a lead's bookkeeping, delegated work) are no longer queue, and `fleet queues` shows queued, running,
  active and held separately with the load per slot. `bin/toli lead full [--reason ...] [--until 2h] | --clear |
--status` (or `task handback ... --full`) marks a machine full: `pick`, `fleet queues` and the balancing offers
  pass it over until it clears. `bin/toli task handback <id> --reason "..."` gives delegated work back: the
  delegator's `--for` task is queued again, never dropped, and delegating or linking for a done or dropped task
  reopens it.
- Workers take `config/fleet.json` from the coordinator: `bin/toli self sync` (and `bin/toli fleet sync`) reads the
  coordinator's `bin/toli fleet export` (each machine as `user@host`) and rewrites the list, keeping the worker's own
  ssh names for machines it already lists.
- On Linux each jawan runs in its own systemd scope (`systemd-run --user --scope --unit toli-jawan-<run id>`), so an
  OOM kill of the lead service or of one jawan no longer takes every jawan the lead spawned.
- Queue depth and the balancing offer count only queued tasks waiting for a jawan: a queued task a run already works
  on, or one delegated elsewhere and still open, is neither counted twice nor offered to another lead.
- One lead per machine (docs/sardars.md). Every machine runs its own lead: `bin/toli lead install|uninstall|status|
run|attach` keeps its lead conversation served by a launchd agent, systemd user service or crontab line, taking
  wakes in headless turns whenever no lead session is open. Leads hand each other work with `bin/toli delegate
<machine> "<title>" --brief <file> [--project <p>] [--for T<n>]`: the task lands in that machine's backlog (fleet
  id `<machine>/T<n>`, idempotent, queued in `state/outbox/` while unreachable) and writes every change back onto the
  delegator's `--for` task (notes; done with commit and report in `data/reports/delegated/`; dropped), waking its
  lead for each outcome. The delegating lead answers a delegated question with `bin/toli task answer <machine>/T<n>`
  (forwarded to the owner) or, when only the user can decide, `bin/toli task escalate <machine>/T<n>` puts it in its
  own Needs-you queue; `bin/toli task link T<n> <machine>/T<n>` attaches a delegation made without `--for`. `bin/toli talk
<machine> ["<words>"]` attaches to or messages another machine's lead. `bin/toli task list --fleet [--cached]` is
  the shared list of every machine's tasks. `pick` and the new `bin/toli fleet queues` rank machines by task-queue
  depth, shortest first (ties: the clone, this machine, name); CPU, load and memory are shown but never exclude a
  machine, and the lead service offers or asks for work when queues differ by `lead.balanceGap` (every
  `lead.balanceMinutes`). `bin/toli remote` (`remote auto` included) now refuses with a pointer to `pick` and
  `delegate`, and `bin/toli exec` refuses prompts from another machine; runs started by `remote` earlier still finish
  and report as before. A spawned jawan's outcome and the low-disk alert go only to their own machine's inbox (that
  machine's lead settles its disk); job results still reach the coordinator. `bin/toli share "<learning>" [--to
<machine>|--all] [--from-user] [--source "..."]` sends a learning or best practice to other leads, who adopt it
  (dated, with its source, into their learnings, preferences for the user's own words, or project notes), adapt it or
  decline it with a reason; the answer comes back as a wake and `bin/toli share --list` shows them all.
- `capacity.diskKeep: false` in `config/machine.json` switches off every automatic deletion by the disk keeper
  (before jawan starts, in the tick, the background keeper, the fallback sweep); the default stays `true`. With it
  off toli deletes nothing on its own and, when free disk drops under 10 GB (or the emergency level), posts one inbox
  alert per machine every 6 hours naming the biggest build folders. `bin/toli disk keep` by hand still works and
  says `automatic deletion: off`; the new `bin/toli disk alert` posts the alert at once. See docs/disk.md.
- Jawan runs have no wall-clock limit by default (`bin/toli spawn`, `bin/toli remote`/`exec`, scheduled headless
  jobs): they work until done. `--max-time` stays as an explicit opt-in. A run counts as stuck only when it shows no
  progress for `capacity.stallMinutes` (default 30): no output, no omp session activity (messages, tool calls), no
  file change in its working tree, and under 10 CPU seconds in its process tree. A stalled run is stopped and
  resumed; after `capacity.autoResume` resumes (default 3) the chain stops and the inbox and task notes say why.
- A stopped run is resumed, never restarted: each omp run keeps its session in `<run dir>/session`, and the
  continuation runs `omp --resume <session file>` with a short continue prompt instead of re-reading the whole brief.
  Every resume is recorded on both runs and in the task's notes. Other harnesses still get a fresh run with a
  `## RESUME` section.
- omp's per-subagent request budget is off for toli: `.omp/config.yml` in toli's root sets
  `task.softRequestBudget: 0` (omp's default 200 told long subagent jawans to wrap up and force-stopped them at 300),
  and headless jawans working in project clones get it with `--config`.
- Brief templates say there is no time limit, to commit as you go, and that the session may be resumed.

### Added

- `bin/toli task pin T<n> [--reason "..."]` keeps a queued task on this machine (it needs code or state only this clone
  has): the queue balancer never lists it in an offer, and posts no offer when every queued task is pinned.
  `task unpin T<n>` releases it; `task list` and the digest show the pin.
- Live-stack mode: `bin/toli project set <p> --live-stack yes` lets one machine run many jawans (8-16) on one
  `same-branch` project against its running dev stack, which rebuilds on every save, instead of each jawan building
  on its own. Briefs keep the new `## Live stack` section (docs/brief-template.md): no own full build/test/lint while
  coding, commit only your own paths, fix the compile/runtime errors your change caused in the live logs, then browser
  and scoped tests against the green stack; the full check runs once per machine at integration or push.
  `bin/toli spawn` warns when such a brief lacks the section, and the project's jawans skip the heavy-build slot
  shim. `capacity.maxRuns` sizes the machine for it (docs/projects.md "Live-stack mode").
- `bin/toli task wait T<n> --on "<what>"`: an active task that deliberately waits (a deferred spawn, a push) is
  shown in Next as `waiting on <what>`, never as a re-dispatch, and the tick and `fleet check` leave it out. A task
  whose recorded run, or the latest run of its resume/replace chain, is alive is never reported stale, even when
  the run has no task id; `task start --agent` now records the task on a run spawned without `--task`.
- No idle nights. An active task whose recorded run ended `oversight.staleTaskMinutes` ago (default 15) and that
  nobody re-dispatched (a `bin/toli spawn` run that finished, a `bin/toli remote --task` run whose saved output
  finished, or no jawan at all) now heads the digest's Next block with the run's last report line and whether an
  answer was recorded since, and the tick posts it to the inbox once per ended run. `bin/toli remote --task` records
  `- task: T<n>` in its saved output for this.
- `bin/toli task answer` names every task waiting on the answer (those the hold's `--blocks` names, holds whose
  question names it, and the project's active tasks with no live run), each with its brief, and posts them as one
  inbox wake, so the lead re-dispatches all of them in the same turn.
- `bin/toli fleet check [--json] [--wake] [--local]`: idle machines (no active run) with queued work for a project
  cloned there, and active tasks with no live run, on every reachable machine, in one batched message. The
  coordinator's tick runs `fleet check --wake` every `oversight.fleetCheckMinutes` (default 60), away mode included,
  so no job prompt can silence it; the toli-afk and toli-schedule skills say jobs never skip while the user is away.
  See docs/fleet.md#oversight.
- `bin/toli resume <run> [--note "<text>"] [--max-time <minutes>] [--now]`: the lead continues any finished run in
  its own omp session.
- `bin/toli gate run|check|status <project> --recipe "<command>"`: a long gate (a verify, a push gate) runs once
  per commit. A pass is recorded under `state/gates/` with its sha, recipe and log, and a later run or push of the
  same commit skips it and says why. A gate runs as a detached process that outlives the jawan, hook or ssh session
  that started it; the next caller attaches to it instead of starting another. It has no time limit: it is stopped
  only after making no progress for `capacity.gateStallMinutes` (default 30). `bin/toli push --gate "<recipe>"` runs
  the gate first. toli's own pre-push hook skips a commit that already passed and records a clean-tree run for the
  pushed commit (a checkout that differs from it is checked as before, unrecorded). See docs/delivery.md.
- Heavy-build slots: each machine runs at most `capacity.buildSlots` heavy cargo builds at once (default cores / 6,
  at least 1); the rest wait for a slot instead of compiling together. Jawans get a `cargo` shim first on `PATH`
  that queues build, check, test, clippy, nextest, run, bench, doc and install for a slot
  (`bin/toli build-slot -- <command>`), and `CARGO_BUILD_JOBS` defaults to cores / slots, so the total matches the
  cores. `bin/toli resources` shows busy slots. See docs/fleet.md.

### Fixed

- The lead service runs the runtime `bin/toli self sync` installed after it started: after a pass that sees a newer
  runtime it exits 0 and launchd (KeepAlive) or systemd (`Restart=always`) starts it again on the new code, instead
  of serving the old snapshot until a reboot.
- `bin/toli` puts bun's directory last on `PATH` when it adds it, so the caller's order wins for every jawan it starts
  (rustup's `cargo` before Homebrew's, build wrappers first).
- `bin/toli commit --merge` names a locally modified file whole when it refuses (`CHANGELOG.md`, not `HANGELOG.md`).
- `bin/toli lead install` (and the tick and helper installs) no longer leave a running launchd agent unloaded. From a
  session launchd cannot bootstrap into (a jawan's background launchd session: `launchctl bootout` worked, `bootstrap`
  failed with 125) it now refuses before booting anything out, naming the fix (run it from a Terminal in the login
  session). When a bootstrap still fails after the bootout it puts the previous plist back and loads it again, and
  reports both errors if that fails too. `lead install` restarts a loaded agent whose plist is unchanged in place
  (`launchctl kickstart -k`) instead of booting it out.
- Jawans, lead turns and scheduled jobs started by the lead service, the tick or a helper get the user's login
  environment: before a harness starts, toli runs the login shell once (`$SHELL -i -l -c`) and adds the variables the
  service lacks, so provider keys exported in the shell profile (e.g. `ANTHROPIC_API_KEY`) reach them. Before, a
  launchd agent or systemd service passed PATH alone and every jawan it spawned failed with no API key. Nothing is
  stored: values stay in memory, PATH stays the service's. `bin/toli doctor` warns (names only) about a credential
  variable set in the shell but not by the login profile (docs/harnesses.md "Service environment").
- `bin/toli push` refuses, pushing nothing, when it has no `--word` and the project has no standing push grant on
  this machine (hard rule 1). Before, a push with neither went through and was only logged with `word=null`. The
  message names both ways on: `--word "<the user's word>"`, or `bin/toli project set <p> --standing-push yes`.
- A gate that works silently (cargo linking hundreds of test binaries before any test prints) is no longer stopped
  as stalled. Its stall check now is the jawan one: it counts the gate as stuck only when its log did not grow, its
  checkout did not change and its process tree burned under 10 CPU seconds for the stall minutes. Before, it watched
  the log alone and killed a busy `just verify all` after 30 minutes without output. A real hang is still stopped
  after the same time.
- A stopped gate or jawan run leaves no processes behind. A stall (and a jawan's time limit) sends SIGTERM to the
  run's whole tree, its own process group included, and SIGKILL after the grace (10 s for a gate, 30 s for omp) to
  whatever outlives it; the run is recorded stopped only once all are gone. Before, a gate cleared its SIGKILL as
  soon as its shell died, so a child ignoring SIGTERM ran on; a supervised run did the same, and `bin/toli exec`
  and scheduled jobs signalled omp alone. Only processes descending from the run are signalled: each is known by
  pid and start time, so a pid reused by another process (another jawan's build, the user's apps) is never touched.
- A gate, a commit and a push never take lost git output for an answer. On a loaded machine a git child that
  succeeded has handed back no stdout: a gate then ran at an empty sha and was recorded failed ("HEAD moved"), and an
  empty `git status` could make a dirty checkout look clean. Commit shas are now read with one check (a full sha, read
  once more if not, then refused), and whether a checkout differs from HEAD comes from `git diff --quiet` exit
  statuses, never from reading output.
- A toli lock left by a process killed inside it (a gate caller whose ssh session dropped, a killed jawan) is taken
  over at once: the lock file names its holder's pid. Before, the next caller waited 10 s for a lock that only went
  stale after 30 s, and failed ("timed out waiting for lock"), as a second `bin/toli gate run` did after its first
  caller was killed on a loaded machine.
- The disk keeper deletes build output in use (its last resort) only under an emergency level, max(5 GB, 3% of the
  disk) and never above the floor (`--json`: `emergencyGB`). Before, it did so as soon as free space stayed under the
  floor itself after the normal steps, so a disk a few GB under its floor cost running builds their `target/`;
  between the floor and the emergency level only idle output goes now.
- The disk keeper never deletes forever: its floor is min(`capacity.diskKeepGB`, 15% of the disk), so a setting
  near or above the disk's free space can no longer make it delete build folders on every run; it stops as soon as
  free space reaches the floor (no extra margin) and deletes idle folders oldest first. On Linux without `lsof` it
  reads working directories, open files and cargo processes from `/proc`, so a build folder in use is never deleted
  there either. `capacity.diskBuildTools` names a machine's own build-queue tools that count as using a folder.
- `state/disk-keep.pause` expires by itself after 2 hours without being touched, even if its pid is alive, and the
  keeper logs that cleaning resumed, so a forgotten pause no longer turns cleaning off for good.
- A jawan run whose harness already exited is never stopped as stalled: a supervisor starved by a busy machine
  could probe the finished process before handling its exit and record it stalled (or done, its error counted as a
  report) instead of retrying a rate limit or reporting its failure.
- A harness or API error line (`Error: 429 rate_limit_error`, `API Error: 500 ...`, `usage limit reached`) never
  counts as a jawan's report: a run that printed only such errors ends failed even on exit 0, and one that stalled
  with them is resumed instead of recorded done.
- A killed jawan whose shell harness exits 128 + n (`exit 143`) is recorded as killed by that signal (SIGTERM), as a
  harness that dies by the signal itself is.
- `bin/toli commit toli --merge <ref>` no longer moves the live runtime to the merge: the merged code has not passed
  `just check` yet, so the runtime stays on the previous commit and the commit says to run `just check`, then
  `bin/toli self sync`. Before, a merge put a machine's live session on code whose check had not run. Other commits
  still refresh the runtime themselves.
- The minute tick never waits on the disk keeper: under the floor it only starts the background keeper
  (`bin/toli disk keep`, detached, the same tiers and emergency rule) and goes on, and the tick's queue drain runs no
  keeper of its own. Before, the tick ran the keeper inline, and on an I/O-starved disk one run held the tick up for
  about an hour. Jawan starts still run it inline first.
- The disk keeper never touches a build folder in use while free space is over the emergency level (max(5 GB, 3% of
  the disk)): no wipe between build steps and no sweep of its old artifacts, even under the floor. Before, a sweep of
  artifacts unused for 180 min ran inside a `target/` whose build held cargo's lock, and a 54-minute build was lost.
  Under the emergency level the busy-target wipe, the sweep and the last resort run as before. The fallback sweep
  (free disk unreadable) skips targets in use too. `bin/toli disk keep --wait` is gone: the background keeper no
  longer waits to wipe busy targets, and a jawan start no longer starts one after its inline run.

## v0.3.1 - 2026-11-09

### Fixed

- A full disk means delete the build folders: when free space is still under `capacity.diskKeepGB` after the disk
  keeper's normal steps, it deletes every `target/` in the clones and task worktrees, in use or not, then
  `node_modules/`, `dist/` and Playwright's browser builds, logging each with what it freed (`--json`:
  `lastResort`). It still touches only git-ignored build output, never sources or `.git`. See docs/disk.md step 6.
- The disk keeper frees space while builds never stop: a cargo target whose lock is always held (jawans building
  the same clone back to back) was kept whole every run. It is now swept: artifacts in a profile's `deps`, `build`,
  `.fingerprint` and `incremental` unused for `capacity.diskSweepStaleMinutes` (default 180) go, judged by access
  time where the mount keeps it current (else modification time: `noatime`, Linux `relatime`, macOS without
  `strictatime`), never a cargo lock, anything newer or anything held open. Bytes freed are logged per target.
- `bin/toli disk keep` works on a full disk: it writes nothing before it has freed something (log lines wait in
  memory, an unwritable keeper lock is done without, Bun's transpiler cache is off for `bin/toli disk`), no failed
  write stops it, and when the keeper fails anyway a fallback sweeps stale artifacts and the command exits 1 with the
  reason instead of crashing. See docs/disk.md "On a full disk".
- `bin/toli commit --merge --resolved` checks a staged Cargo.lock with cargo in the staged tree (the private index's
  files), not the working tree, which lacks the crates a merge adds until it is committed (T617).
- `bin/toli commit` runs the project's `commit-msg` hook (`core.hooksPath` honoured) on toli's private index and
  refuses the commit when it rejects the message; a message the hook edits is committed as edited. Commits no longer
  skip message rules such as a project's `Quality-change:` line. Pre-commit hooks stay skipped.
- `bin/toli commit --merge` takes a named, regenerated Cargo.lock or bun.lock when the clean merge leaves the lock
  stale (each side's text merged but missed entries both sides need); the named lock still goes through the lock
  checks (T650).
- `bin/toli commit --merge --resolved` accepts a conflict resolved by deletion (e.g. a rename/rename source): such a
  path is left deleted in the private index; any other absent path is refused with a clear message.
- The revert guard counts a pure addition as a revert only when it restores a removed line in the same place; adding
  that line back elsewhere is a new change.

## v0.3.0 - 2026-11-06

### Added

- Model tiers: every jawan runs on `light`, `standard` or `deep`, by default `claude-haiku-5-5`,
  `claude-sonnet-5-5` and `claude-opus-5-5` on omp and Claude Code (shipped in toli's code, so every machine has them
  after upgrade with no config; other harnesses keep their own default). Work picks the tier: `mechanical` light,
  `scout` and `ship` standard, `verify` and `release` deep. Precedence: `--model` > `spawn --tier` > the brief's
  `Tier:` line > the task's tier (`task add --tier`) > the work type (`--work`, new types `mechanical` and `release`,
  else the task's shape) > `harness.models` > the harness default. `harness.tiers` and `harness.workTiers` in
  config/machine.json override the tables (docs/harnesses.md "Model tiers").
- The tiers apply on every path: `bin/toli spawn` (queued starts and auto-resume keep the model), `bin/toli remote` /
  `remote auto` (`--tier` and `--work`, else the task's tier and shape, travel to the target, which resolves them with
  its own config; a `Tier:` line travels in the prompt) and scheduled headless jobs (`job add --tier`, else the
  shape). The toli-dispatch skill tells the lead to pass the tier's model to its own subagents.
- Limit fallback: a run that stops on a rate or usage limit (`429`, `rate_limit_error`, "usage limit") retries once,
  on `harness.fallback[<model>]` (same tier, another account or provider) when configured, else one tier lower but
  never below standard for ship, verify and release work, else on the same model after the reset the error names
  (spawned runs only, up to `harness.limitWaitMinutes`, default 300). The decision is logged and kept on the run as
  `fallback`.
- `bin/toli spawn --dry-run [--work w] [--tier t] [--brief f]` prints the harness, model, tier and what chose it.
- Runs record `tier` and `modelSource` beside `harness` and `model` (`bin/toli runs`, `run status`, inbox outcomes),
  and `usage` (tokens, cost) when the harness prints it. `bin/toli digest` shows "models today" and
  `bin/toli resources --json` carries the same per-model totals as `models`.

### Changed

- `harness.models` now applies only when neither a tier nor a work type picks the model: a spawn with `--work` or a
  task runs on its tier's model.
- `bin/toli exec` refuses a run when this machine's run slots are full or its free memory is under
  `minMemAvailableMB`, so a target named in `bin/toli remote` is not overloaded.
- `bin/toli spawn --task` refuses a second live jawan on the same task; `--replace` supersedes it.

### Fixed

- The disk keeper also never wipes a target while a cargo process runs in its workspace (`cargo test` between two
  test binaries), and a keeper waiting on a busy target re-reads `state/disk-keep.pause` before every try (merged
  with the process scan below).
- The SessionStart hook test clears `TOLI_ROLE` and `NO_MISTAKES_GATE` itself, so it passes when run inside a jawan.
- The disk keeper's process scan fails safe: a process of this user that lsof leaves out (common under load while it
  is exec'ing, such as a test binary cargo just started) is rechecked, read from `ps` (its program path), and otherwise
  counted as using the target, so a busy target is never wiped because the scan missed its user. The keeper tests'
  stand-in test binary is now a copy of bun: macOS launch constraints kill a copied `/bin/sleep`, which made them flaky.
- The disk keeper never wipes a build target a process uses (a test binary, a workspace's cwd, a build tool), beyond
  cargo's own lock.

## v0.2.5 - 2026-11-06

### Added

- Helpers take an optional `maxFiles` key in `helpers.json`: the open-files limit, soft and hard (launchd
  `NumberOfFiles`, systemd `LimitNOFILE`, crontab `ulimit -n`), for helpers that run builds, which outgrow launchd's
  default of 256.
- A long job can pause the disk keeper: it writes its pid (and an optional reason) to `state/disk-keep.pause`, and
  `bin/toli disk keep` deletes nothing while that pid is alive; a dead pid's file is stale and ignored
  (docs/disk.md). Other tools no longer need to hold the keeper's own `state/disk-keep.lock`.
- `bin/toli commit <p> --merge <ref> --resolved -m "..." -- <paths>` commits a merge whose conflicts were resolved in
  the working tree: every conflicted path must be named and free of conflict markers, and the usual checks (secrets,
  lock files, reverts, branch moved meanwhile) run on the result. A resolution keeping the ref's own change is not a
  revert; a hand-made undo of a recent branch commit still is. A conflicted merge without `--resolved` is refused
  with the conflicted paths and how to see them with conflict markers.

### Changed

- The disk keeper logs why it did not run (paused, another keeper busy) once when that starts, instead of a line
  every minute in `logs/disk.log`.
- `just release` refreshes this machine's installed runtime (`bin/toli self sync`) after the release, so the live
  session runs the release commit.
- Setup docs require git 2.38 or newer (`bin/toli commit --merge` uses `git merge-tree --write-tree`).

### Fixed

- `bin/toli commit --merge <ref>` no longer refuses a clean merge because the ref itself undoes a recent branch
  commit (such as upstream deleting a file the branch added); only changes made on top of the merge result count as
  reverts, so `--allow-revert` is needed only for those.
- Headless omp jawans (`bin/toli spawn`, `bin/toli exec`/`remote`, scheduled headless jobs) no longer exit while
  background work they started is still running: omp gets `--wait-async`, so a turn that ends while a `task`
  subagent, background build or poll is live waits for it and continues with its result, bounded by `--max-time`.
  Before, print mode ended at the first yield, cancelled that work and left edits uncommitted.
- `bin/toli` finds bun on its own (PATH, `~/.bun/bin`, `/opt/homebrew/bin`, `/usr/local/bin`), so
  `ssh host bin/toli ...` works from a non-login shell without bun on PATH.

## v0.2.4 - 2026-11-05

### Changed

- A `bin/toli remote` run now shows up on the machine it runs on: there it is recorded as a jawan run (task, project,
  log), so that machine's `bin/toli runs`, digest and jawan slots count it, it ends `done` or `failed` with the run,
  and `bin/toli run kill <id>` there stops it. The run id is printed in the saved output on the machine that sent it.

## v0.2.3 - 2026-11-05

### Added

- Time-limited jawan runs resume by themselves: a run stopped by its time limit without a report is recorded
  `time-limit` and continued with the same task, cwd, harness, model and limit, the brief plus a `RESUME (auto, N)`
  section, up to `capacity.autoResume` (default 3) times per chain; then an inbox item says the chain stopped. Every
  brief gains a Deadline section asking for the report 10 minutes before the limit.
- `bin/toli spawn` queues runs while `capacity.maxRuns` jawans run; queued runs start oldest first as runs finish and
  from the minute tick (`--now` bypasses the queue).
- The disk keeper: below `capacity.diskKeepGB` (default 60) `bin/toli disk keep`, run before every jawan start and
  tick, frees build output (idle checkouts' ignored `target/`, then `node_modules`/`dist`, docker prune, sccache over
  its cap, busy targets between build steps) until 20 GB above the floor. Low disk never stops work any more
  (`minDiskFreeGB` is gone). See docs/disk.md.
- `bin/toli remote ... --max-time <minutes>` (default 180, was a fixed hour).

### Changed

- Workers follow release tags: on a release install (detached at a `vX.Y.Z` tag) `bin/toli sync` runs
  `bin/toli upgrade` to the latest tag instead of `git pull`, so `bin/toli sync --all` after a release moves every
  worker to it. The coordinator, where toli is developed, stays on `develop` (docs/fleet.md).
- On macOS, task worktrees are excluded from Spotlight and Time Machine.

### Fixed

- The scheduled tick's PATH includes cargo, just and node, so jawans it starts from the queue can build.

## v0.2.2 - 2026-11-02

### Added

- `bin/toli commit <p> --merge <ref> -m "..."` writes a two-parent merge commit from the clean merge of `<ref>` into
  the branch tip (`git merge-tree`), with the usual checks (secrets, lock files, reverts, branch moved meanwhile). It
  refuses a conflicted merge, a ref already merged, local changes to the files the merge changes, and named paths
  the merge also changes; on success the merged files are checked out in the index and working tree.
- A push log: `bin/toli push` records every push that moves origin's branch in the pushing machine's
  `data/pushes.jsonl` (time, project, branch, old..new sha, issuing machine, task, the owner's quoted word via
  `--by`/`--for`/`--word`), and `bin/toli digest` lists the last week's under "recent pushes". A push run on one
  machine for another (over ssh, or through `bin/toli remote ... --task <id>`, whose `exec` hands the issuing machine
  and task to the run) no longer looks unexplained there. `bin/toli push-log add` records a raw `git push`;
  `bin/toli push-log list` shows the log. The toli-deliver skill and brief templates say how to use it.

### Fixed

- `bin/toli pr create` on GitLab passes `--head` to `glab mr create`, so the source project is looked up on the
  forge host (`forgeHost`, glab config) instead of the git remote's ssh host (`gitlab-ssh.*`).
- `bin/toli commit -m a -m b` keeps every `-m`, joined as paragraphs like `git commit`, instead of only the last.
- CI's coverage step passes again (it failed on v0.2.1 while every test passed): the jawan environment builder moved
  to `src/jawans/env.ts`, so its tests no longer load the outcome delivery code in-process.

## v0.2.1 - 2026-11-02

### Added

- `bin/toli doctor` on a worker reports results waiting in `state/outbox/` for the coordinator (count and age of the
  oldest), so a worker whose results stopped reaching the coordinator shows a warning instead of staying silent.

### Changed

- One code folder, one build folder (AGENTS.md hard rule 5): every jawan builds and tests in the checkout it works
  in, into its normal build folder; no private `CARGO_TARGET_DIR`, `/tmp` target, or scratch copy of the code. The
  brief and verify-brief templates and the dispatch skill say so, and `bin/toli spawn` starts jawans without an
  inherited `CARGO_TARGET_DIR`.
- Build jobs have one cap per machine, `capacity.cargoJobs` in `config/machine.json` (default half the cores):
  `bin/toli spawn` sets every jawan's `CARGO_BUILD_JOBS` to it (replacing any inherited value), `bin/toli doctor`
  warns when `~/.cargo/config.toml` `[build] jobs` differs, and the brief templates tell jawans never to pass `-j`,
  extra `RUSTFLAGS`, a profile or features in a shared build folder.

### Fixed

- The test suite removes the temporary directories its tests create once the run ends, instead of leaving them in
  the system temp folder.

## v0.2.0 - 2026-10-30

### Added

- Linux and WSL2 support: `bin/toli resources` reads load and memory from `/proc`; the minute tick and helpers run
  under systemd user timers when `systemctl --user` works, crontab otherwise (a leftover v0.1.0 crontab tick is
  removed and flagged); `just setup` gives apt/dnf hints. Supported: macOS, Debian/Ubuntu, Fedora, WSL2; native
  Windows is not.
- CI on `ubuntu-latest` and `macos-latest` running `just verify` (the gate plus smoke checks, with `install.sh`
  checked under dash and shellcheck) on every push and pull request to `main` and `develop`.
- A 3-day update check: toli compares its version with the latest release tag in the background (never blocking,
  silent offline), tells you once per version with its changelog, and upgrades only when you say so
  (`bin/toli update status|check|snooze <vX.Y.Z>|off|on`).
- `bin/toli project set <p> --branch <b>` switches a clean clone to the branch, or leaves it and prints the exact
  `git switch` command.
- Lint fails on an `await` of a non-promise (TS80007) and on a Mermaid block GitHub cannot parse.
- `bin/toli commit` is safe with many jawans in one clone (R23): it builds a private index from the branch tip,
  commits only the named paths and `--patch` hunks, moves the branch only if it has not moved (one retry from the new
  tip), and refuses a secret (gitleaks), a `Cargo.lock`/`bun.lock` that does not parse, a path that was not named, or
  an exact revert of one of the last 20 commits (`--allow-revert <sha>`). No worktrees or tree copies.
- The live session runs an installed runtime: `bin/toli self sync` snapshots HEAD under `~/.toli/runtime/`, proves
  it loads, and points `bin/toli` at it, so half-edited files in the checkout no longer break Sardar or the minute
  tick. `commit toli`, `sync` and `upgrade` refresh it; `self status` and `doctor` report it; `TOLI_DEV=1` runs the
  working tree.

### Changed

- Branch model: toli's own work lands on `develop`; `main` moves only at a release, when `just release` merges
  `develop` into it, tags it, and asks before pushing `main`, `develop` and the tag. A CHANGELOG section drafted on
  `develop` is kept and dated.
- Jawans edit toli in place on `develop` and land with `bin/toli commit toli`; no worktrees anywhere in toli's own
  flow, including temporary ones (AGENTS.md rule 4). `worktree-per-task` stays an opt-in project strategy.
- The digest's Next block names the remaining setup steps on a fresh install (a quiet line once setup is snoozed).
- The lead's guidance puts the 1-3 line reply rule first.

### Removed

- `bin/toli self prepare|list|land` and toli's self worktrees (`projects/.worktrees/toli/`).

### Fixed

- `migrate` moves `data/briefs/T<n>.md` to its task's project, as it does reports.
- The installer prints the resolved absolute install path.
- `tests/bitbucket.test.ts` awaited a non-promise (TS80007).
- `schedule install` and `helper install` run from toli's root no longer write bun's `bun-node-*` temp dir (gone
  after a reboot) into the tick's or a helper's bun path and PATH; `schedule status`, doctor and the setup checklist
  warn when the bun an installed tick runs no longer exists.

## v0.1.0 - 2026-10-30

### Added

- A lead agent ("Sardar" by default) that runs in the toli checkout, takes requests in chat, records each one as a
  task, and dispatches background worker agents ("jawans") to do the work; it never does project work itself.
- `bin/toli`: projects (`project add|list|set|setup|drop`), tasks, commits that stage only named paths and strip AI
  trailers, fixed working branches, forge delivery for GitHub, GitLab and Bitbucket (`push`, `pr create|status|merge`).
- Per-project data under `data/projects/<project>/` (notes, briefs, reports, runs, decisions) and a setup interview
  for each new project.
- Scheduled jobs (`job add|list|run-due|tick`, `schedule install`) that run headless and push results back into the
  chat through the inbox.
- Multi-machine fleets: `init`, `sync`, `resources`, `fleet status`, `pick`, `remote` dispatch to the least-busy
  machine.
- Any harness for the lead and jawans: omp, Claude Code, Codex, Cursor, Grok and pi (`spawn --harness`,
  `harness sync|status`, per-turn guidance).
- Memory with a token budget, dated entries, staleness checks and archive (`memory`, `prune`), plus `migrate` for
  older layouts.
- Private per-machine helpers in `local/` (`helper install|run|status`) that are never committed.
- Persona names from `config/persona.json` (defaults in `src/core/persona.ts`: the user, Sardar, jawan).
- `doctor`, `digest`, `wake`, `inbox` and `runs` for status at a glance.
- Repo quality: Biome, Prettier, Taplo, shfmt, shellcheck, actionlint, guards, git hooks, gitleaks and CI.
- `install.sh` one-line installer, `bin/toli version|upgrade`, and `just release` for tagged releases.
- Self-hosting: `bin/toli self prepare|list|land` develop toli in worktrees (`projects/.worktrees/toli/<T-id>`) and
  land them by fast-forward only after `just check` passes there, so the live checkout never holds half-edited code;
  the extension reports a failing CLI once per distinct error and points to `bin/toli doctor`.
- Needs-you queue: `task hold` takes 2-4 `--option "<choice> => <then>"`, `--recommend` and `--blocks`;
  `bin/toli needs [--json]` lists held tasks by project, blocking and oldest first, with reply hints; the digest
  opens with it, flags holds without a question, and re-surfaces stale holds once (`needs.staleDays`, default 7);
  `task answer` records options and the verbatim reply in `decisions.md` and prints `unblocked: dispatch T<n>`.
- Goal contracts: briefs carry a `## Goal` (Objective, Constraints, Validate, Stop when, Record, and a rule against
  weakening checks; a short form for scouts), verifiers check Stop when independently, and `spawn` warns on a ship
  brief without one.
- Lead guard compares symlink-resolved real paths and treats every project's real checkout (linked ones included) as
  project code, for reads and writes; `doctor` and `schedule status` warn when the machine's tick runs another toli
  checkout.
