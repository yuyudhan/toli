# Machines: the fleet

toli runs on one machine or many. Each machine has its own clone of toli, its own private records and its own lead;
the jawans on all of them together form the paltan. Work goes to the machine with the shortest queue, through that
machine's lead ([sardars.md](sardars.md)).

## Roles

- **Every machine has a lead.** Its lead service (`bin/toli lead install`) keeps one lead conversation served when
  no terminal session is open. Each lead dispatches only its own machine's jawans, every jawan reports only to it,
  and leads hand work to each other with `bin/toli delegate` ([sardars.md](sardars.md)).
- **Coordinator**: the machine whose lead you talk to day to day, and the one that keeps the fleet view. It sees the
  whole fleet (`bin/toli digest --fleet`), syncs every machine (`bin/toli sync --all`), and receives the other
  machines' job results and toli alerts in its inbox.
- **Worker**: any other machine. Every job result and alert is also sent to the coordinator's inbox; when the
  coordinator is unreachable, results wait in `state/outbox/` (with any delegations, delegated-task reports and
  `talk` messages for other machines) and the per-minute ticker retries them. On a worker, `bin/toli doctor` warns
  while results wait there; a backlog that does not drain means `ssh <coordinator ssh> true` fails from the worker.
  A coordinator that takes no inbound ssh pulls them instead ([below](#machines-that-take-no-inbound-ssh)).
  When the coordinator's ssh name changes (a VPN peer re-registered under a new name), re-run `bin/toli init` on
  every worker with the new `--coordinator-ssh`.

Set the role once per machine (the "set up toli" flow asks for it, [setup.md](setup.md)):

    bin/toli init --name <machine> --role coordinator
    bin/toli init --name <machine> --role worker --coordinator-ssh <host> --coordinator-root <path>

### The fleet list

The coordinator's `config/fleet.json` is the fleet list; list every machine there:

```json
{
    "machines": [{ "name": "<machine>", "ssh": "<host>", "root": "/path/to/toli" }]
}
```

Workers take it from the coordinator: every `bin/toli self sync` on a worker (and `bin/toli fleet sync` by hand)
reads the coordinator's `bin/toli fleet export` over ssh and rewrites its own `config/fleet.json`, so a machine added
or removed on the coordinator reaches every worker with its next sync. The machines reach each other over plain
`ssh` (`<host>` is anything `ssh` accepts, including an alias from `~/.ssh/config`). An alias only exists where it
is configured, so the export gives each machine as `user@host` resolved through the coordinator's ssh config; a
worker reaches the coordinator by its own `coordinator.ssh` and keeps the ssh name it already has for a machine it
lists (edit a worker's entry to point at an alias that works there; the next sync keeps it). A worker whose
coordinator is unreachable keeps its list and says why. Each machine's `data/projects.json` lists only the clones on
that machine; a project may be cloned on several.

toli's calls to other machines share one ssh connection per host: they run `ssh -F state/ssh/config`, a generated
config that includes `~/.ssh/config` and `/etc/ssh/ssh_config` first and then sets `ControlMaster auto`, `ControlPath
state/ssh/%C` and `ControlPersist 10m` for every host, so the calls of the next ten minutes reuse one login instead of
opening a connection each (which security monitoring reads as many logins). ssh keeps the first value it reads, so a
host's own `Control*` lines in your ssh config win (`ControlMaster no` turns sharing off for it). `state/ssh` is
mode 0700. Before a call, a control socket whose master does not answer `ssh -O check` within 2 seconds is removed,
so a wedged master never holds a call past its timeout; the master, which carries every shared session (long `exec`
runs too), drops a link dead for two minutes (`ServerAliveInterval 30`, `ServerAliveCountMax 4`). A checkout whose
path is too long for a unix socket there (`state/ssh` longer than 45 characters) opens a connection per call, as
before.

### Machines that take no inbound ssh

A machine that takes no inbound ssh is never ssh-ed into by toli on any other machine (a personal computer the fleet
must not log into). It still ssh-es out: its delegations and `talk` reach the others over ssh as usual. Mark it in
either of two places; one is enough:

- **On the machine itself**, at setup: `bin/toli init --name <machine> --role <role> ... --inbound off` writes
  `"inbound": false` to its `config/machine.json` (`--inbound on` clears it; a rerun without the option keeps it). Its
  tick pulls from then on, whatever its copy of the list says, and each pull carries the flag to the machine pulled
  from (below).
- **On the coordinator's list**, as its entry's `"inbound": false`:

```json
{ "name": "<machine>", "ssh": "<host>", "root": "/path/to/toli", "inbound": false }
```

The list's flag reaches the machine only through `fleet sync` or a pull, so a machine marked only there, whose list
was copied before the flag was set, never learns it while its coordinator takes no inbound ssh either. Mark such a
machine on itself.

Everything the others would deliver to it over ssh (job results and alerts, `talk`, delegations, delegated-task
reports and links, share answers, task answers and escalated answers, queue offers) stays in their
`state/outbox/`. Its minute tick runs `bin/toli outbox pull`: it ssh-es to each other machine and runs `bin/toli
outbox pending --for <itself>` there (the items queued for it, oldest first, by when they were queued), applies each
item here with the same `bin/toli` command an ssh delivery would have run (`inbox add`, `delegation
receive|update|link`, `share receive`, `task answer`), then runs `bin/toli outbox ack --for <itself>` there, which
drops the applied items and, for a delegation, records the task id it got. So:

- **Each item is applied once.** An applied item is recorded in `state/pulled/<machine>.json` until its ack lands;
  pulled again (the ack was lost), it is acknowledged again, not re-applied.
- **Nothing is lost while either side is offline.** A machine that does not answer keeps its items for the next
  pull; an item that fails to apply stays queued.
- **Order holds per sender.** The first item that fails stops that sender's batch until it applies.
- **A machine speaks only for itself.** An item whose `from` is not the machine it was pulled from is dropped, not
  applied.

The pull also carries this machine's `fleet export`: a worker whose coordinator takes no inbound ssh takes its list
from each pull (its own `fleet sync` does not contact the coordinator), and any other machine learns the flag. From
then on no toli call there ssh-es into it: sends queue for the pull, fleet reads (`fleet status`, `digest --fleet`,
`task list --fleet`, `fleet check`, `sync --all`) skip it with the reason, `talk <machine>` without words refuses,
and a call that forgot the check fails in `sshArgs` before running ssh. `bin/toli doctor` there reports such
messages as waiting for the pull (a warning only once the oldest is 10 minutes old, i.e. the pulls stopped), never as
an ssh problem. To take ssh again, drop the flag on the coordinator (and run `bin/toli init ... --inbound on` on the
machine if it was marked there) and run `bin/toli outbox pull` once there: the list it carries clears the flag on the
others, and their queued items go by ssh from then on.

`bin/toli doctor` catches a machine whose pulls never started:

- On the pulling machine, a `pull` line: a warning while it has never pulled (`state/pull-last.json` records the
  last pull that reached a machine, over ssh or HTTPS).
- On a sender, the `outbox` line names a puller that has never asked it for its items (`state/pullers.json` records
  each one's last ask) once the oldest is 10 minutes old, with the fix: mark it on itself with `--inbound off`.
- On a sender, items for a machine reached by ssh that have waited over an hour add a hint: if that machine takes no
  inbound ssh, mark it so it pulls them.

#### Two machines that both take no inbound ssh

Neither can reach the other: a pull skips a sender marked `"inbound": false` (it could not ssh in), and a send to a
pull-only machine only queues. They exchange messages through a **relay**, a paired peer both reach: each pairs with
it, and each runs `bin/toli peer trust <other> --key <its key> --via <relay>`. Items then travel sealed for the
recipient and signed by the sender, so the relay can neither read nor forge them, and the recipient applies each as
a message from its sender ([peers.md](peers.md#relay)). The ssh pull still never takes items one machine left for
another: there a machine speaks only for itself.

#### Adding a person's machine

A new machine on the office network (a person's Mac on NetBird) joins with one command, no code and no step on any
box ([peers.md](peers.md#talking-on-the-office-network)): `bin/toli peer add <coordinator> --fleet`. It pairs with
the coordinator, pins every fleet box from the coordinator's signed roster, and pairs on first contact with each box
it reaches, so every box pins it too. A box it cannot reach directly is pinned through the coordinator as relay.

For a machine the boxes cannot reach and that cannot reach them, the coordinator introduces it instead:
`bin/toli peer introduce <name> --fleet --why "..."`, once each box has run `bin/toli peer allow <coordinator>
introduce`: its owner at its terminal, or its Sardar with `--by sardar --why "fleet introducer"`. A `bin/toli exec`
from the coordinator is logged as the Sardar acting for it, never as the owner ([peers.md](peers.md#pairing)). That
replaces the `peer trust --via` pins made by hand.

### Unreachable machines

Each tick moves the fleet's messages in one pass: a machine that takes no inbound ssh first pulls (from every other
machine at once, with a 5 s `ConnectTimeout`, each machine's items applied as soon as they arrive, so one that is
down or slow never holds up another's), then the outbox goes out (5 s `ConnectTimeout` too). Within the pass a host
is tried until its first failure only: its other items wait, in their order, for the next pass, and the tick log has
one line for them (`outbox: pending 3 items for linux-4 left queued: ...`). A host the tick's ssh did not reach
(ssh's own exit 255, or a timeout) is also backed off across ticks in `state/reach.json`: the tick leaves it alone for
30 s after the first failure, doubling with each one after, at most 10 minutes; any call that reaches it clears that.
A failure that says this machine itself has no network (`Network is unreachable`: its own link or NetBird is down) is
a local outage, not the host's: the host is skipped for the rest of the pass but never backed off (T2742).
The pull line counts such machines (`pull: 2 waiting, 2 applied, 2 acknowledged; 4 machine(s) held back`). A hand-run
`bin/toli outbox pull`, and a send's own delivery, try backed-off machines anyway and do not back them off.

`fleet status` and `fleet check` say why a machine did not answer. A mesh VPN's userspace client may accept a TCP
connection to any of its addresses, so a host that is off the network shows up as an ssh banner timeout or a TLS
error. When the `netbird` CLI answers, the machine's NetBird peer (matched by its ssh host, the host name `ssh -G`
resolves it to, or its paired peer address) decides: a peer that is not `Connected`, or an address on the NetBird
network that is no peer, reads `off the network: NetBird peer <fqdn> is Connecting, last handshake 3 h ago`; a
connected peer keeps the probe's own errors, with its state after them. Without NetBird, a timeout, no route or
banner timeout reads `no route / host down (<ssh's error>)`, leaving out the HTTPS error.

The fleet probes (`fleet status`, `fleet queues`, `fleet check`, `pick`, the lead's balancing pass) ask every machine
at once, each capped: 10 s for the HTTPS try of a paired peer (the mesh accepts the connection to a host that is off
the network, so an uncapped request would wait its full two minutes), then ssh with a 5 s `ConnectTimeout` and a 20 s
cap. A machine that no route reached is backed off in `state/reach.json` under `fleet:<name>` on the tick's schedule
(30 s, doubling, at most 10 minutes), and so is a machine reached only by ssh while the tick's own ssh to it is backed
off. A backed-off machine is not probed: its row leads with the failure that backed it off, `(not probed: unreachable
3 times in a row, next probe in 240 s)`, and shows the last snapshot seen from it (`state/fleet-seen.json`) marked
stale: `m3: unavailable: unreachable: ... (stale, last seen <at>: queue 2 (...), ...)` in `fleet status`, `; stale,
last seen <at>: queue 2 (...)` in `fleet queues`, `lastSeen` in `--json`. A stale snapshot is never ranked or picked.
The first probe that reaches the machine clears its backoff, and so does `task list --fleet` reaching it over ssh
(which clears the tick's backoff of its ssh host too). A local outage backs no machine off: a probe that failed with
`Network is unreachable`, or a pass in which every probed machine (two or more) went unreached at once, says nothing
about those machines, so the first pass after the network returns probes them all again instead of reporting them
unreachable from a backoff taken while this machine was offline (T2742). `digest --fleet` asks only the machines its
probe reached for their digest, up to 8 at once over ssh with the same 5 s `ConnectTimeout`, listed in fleet order; an
unreachable or backed-off machine is not asked, and its section gives the probe's reason and `stale, last seen <at>`.

A paired machine is also not probed while its heartbeat row (`state/fleet/connectivity.json`, `bin/toli fleet
connectivity`) is fresh and `down`: its row gives the heartbeat's diagnosis instead, which tells a live host whose toli
is down (`connection refused`) from a network or host that is down (`no answer`) ([peers.md](peers.md#heartbeat)).

Passes never overlap: one that finds the previous still running (overlapping cron ticks) leaves the round to it. A
tick that waits on its headless job runs runs a pass every minute meanwhile, since launchd and systemd start no tick
while one is running.

## Capacity and picking a machine

    bin/toli resources [--json]               # this machine: queue, jawans, load, memory/disk, jobs, build slots, clones
    bin/toli fleet status [--json]            # every machine, probed over ssh in parallel; unreachable is not fatal
    bin/toli fleet queues [--json]            # every machine's queue, lightest per jawan slot first
    bin/toli pick [--project <p>] [--shape s] [--verify] [--title "<t>"] [--brief <file>] [--force] [--json]
                                              # the machine for one unit of work; exit 2 with reasons when none

`pick` and `fleet queues` rank machines by queue per jawan slot: queued tasks plus tasks parked for a free slot here
(below) plus running jawans (spawn runs and native subagents recorded with `task start --agent`) plus waiting runs,
over `capacity.maxRuns` (active tasks with no jawan here, such as a lead's bookkeeping, work delegated elsewhere or a
wait on anything but a slot here, and held tasks are not queue). Lightest first;
on equal load a machine with the project's clone wins, then this machine, then name
order. Left out: an unreachable machine, one whose lead said it is full (`bin/toli lead full --reason "<why>"`), one
whose lead declines the project (`bin/toli lead decline <p>`), for ship work (builds and verifies) a release rail for
the project ([below](#release-rails)), one without the
project's clone when its URL is unknown here, one whose branch-per-task clone of the project a live jawan holds, and
one whose free memory is under its own `minMemAvailableMB` or free disk under its own disk emergency level; when none
is left, `pick` exits 2. With `--title` or `--brief`, work another machine already has open (the same ticket key or
brief) is not placed again: `pick` exits 2 naming that machine and task, unless `--force`
([sardars.md](sardars.md#queues-decide-where-work-goes), "Placement checks"). Every `lead.balanceMinutes` the
lead service compares the queues and wakes its lead with an offer or an ask for work
([sardars.md](sardars.md#queues-decide-where-work-goes)).

The thresholds in `config/machine.json` (defaults shown; `maxRuns` defaults to `max(1, floor(cpus / 4))`) are shown
for information; only `minMemAvailableMB` passes a machine over in `pick` and `delegate`, as does free disk under the
disk keeper's emergency level. Above that, under `diskKeepGB`, the disk keeper frees build output before work starts
instead ([disk.md](disk.md)):

```json
{ "capacity": { "maxRuns": 2, "maxLoadPerCpu": 0.8, "minMemAvailableMB": 2048, "diskKeepGB": 60 } }
```

`capacity.maxRuns` is still a hard cap on jawans on each machine, shared by `bin/toli spawn` runs and the lead's native
subagents (active tasks recorded with `task start --agent <id>`; a scout, reviewer or verifier recorded on no task
takes no slot, its heavy work waits for a heavy-build slot instead; [harnesses.md](harnesses.md)): with that many
running, a new spawn (or an automatic continuation) is queued and starts when one ends (`--now` overrides), and
`resources`, `fleet queues` and the digest say `jawans at cap N/N (...): queue instead`; `resources` and `fleet status`
count native subagents in `jawans N/M` too, so a lead running every jawan as a subagent reads unavailable at its cap
(`N of N runs active (k native subagents)`), never idle with `jawans 0/N`. A scheduled job running
headless (`bin/toli job run-due`) is no jawan and takes no slot: `resources` and `fleet status` show it as `jobs N`
(`activeJobs` in `--json`; `activeRuns` counts the spawn and exec runs holding a run record). `capacity.autoResume`
(default 3) is how many times a chain of runs that stalled (no progress for `capacity.stallMinutes`, default 30) or
used an explicit `--max-time` without a report is resumed in the same session
([harnesses.md](harnesses.md#jawans-on-any-harness-bintoli-spawn)). Apart from that spawn queue, the build slots
below and the placement checks above, nothing is locked or refused because a machine is busy.

### Release rails

    bin/toli lead rail [--json]                      # this machine's mark
    bin/toli lead rail on [--project <p>]...         # a release rail: for every project, or for the named ones
    bin/toli lead rail off [--project <p>]...        # no longer a rail, or no longer for the named projects

A machine that cuts and ships releases and takes no builds or verifies is a release rail. Its lead marks it with
`bin/toli lead rail on` (every project) or `on --project <p>` (repeatable: only those projects); `off` ends the
mark, `off --project <p>` drops projects from it. The mark is `lead.rail` in its `config/machine.json` (`true` or the
project names). A machine is also a release rail for every project whose landing rail it is (`bin/toli project set <p>
--rail <machine>` on it, "Landing guard" below): the machine that lands a project's work is that project's release
rail. Both travel with its queue (`queue.rail` in `resources --json`); `resources`, `fleet status` and `fleet queues`
show `release rail` or `release rail for <p>, <q>`, and `peer status` prints the `lead rail` mark as `release rail:`.

For ship work (builds, and verify work, which is ship work's check) of a project it is a rail for:

- `pick` passes it over, with the reason `release rail: it takes no builds or verifies` (or `... of <p>`). A rail for
  every project is passed over by `pick` without `--project` too; a rail for some projects only for work of those.
- The balancing between leads never offers it such a task: a rail for every project gets no offer at all and no
  `fleet queues` suggestion, and asks no one for work when its queue is empty; a rail for some projects is offered
  only other projects' work and scout work, and its own ask names the projects it takes no builds or verifies of.
- `delegate`'s next-machine hint (the verify-only refusal's `next by queue`) never names it, and the landing guard
  never picks it, or the project's landing rail, to verify that project's work.
- An explicit `bin/toli delegate <rail> ...` still sends the work, and prints a warning naming the next machine by
  queue; `--rail-ok` sends it without the warning (release work handed to the rail on purpose).

Scout work, release work sent with `--rail-ok`, and `talk` still reach a rail. Unlike `lead full`, explicit work and
`pick --shape scout` still go to it; unlike `lead decline`, it leaves scout work of the project to it.

A silent rail gets a stand-in named. The coordinator's tick treats as a rail of a project both the project's landing
rail (`bin/toli project set <p> --integration-branch <b> --rail <machine>`) and a machine whose last snapshot here
carries its own `lead rail` mark (for every project: the projects of that snapshot). Once it has not heard from a rail
for 30 minutes (no fleet probe answer and no outbox pull, the signals the re-home check reads), it posts one inbox
item: `release rail <machine> silent <time> (<projects>): <n> held tasks, stand-in <machine>`. The item lists each
task this machine delegated to the rail with its `bin/toli task rehome` command, and names the stand-in: a machine
heard from in the last 30 minutes that has every project of the rail, another rail of them first, then an available
machine, then the least loaded per CPU (`none` when no machine qualifies). It is posted once per silence; a rail heard
from again and then silent again alerts anew (state/rail-silence.json). A rail never heard from here alerts nothing.

### Release ledgers

    bin/toli ledger add <project> <KEY>... --state built|bundled|verified|released [--release <r>] [--task <id>]
    bin/toli ledger remove <KEY>...                     # no longer on the release line (reverted, dropped)
    bin/toli ledger list [--fleet] [--json]             # this machine's ledger, or every machine's

A release rail records each ticket its release line holds in its own release ledger (`data/ledger.json`): the Jira
key, the project, how far it got (`built` on the line, `bundled` into a release, `verified` there, or `released`),
and when known the release and the task that built it (`--task <machine>/T<n>` for a task of another machine). A key
already there is replaced, so recording it again as it moves on keeps one entry. The ledger travels with the queue
(`queue.ledger` in `resources --json`, published only when it holds a key), so every machine sees every rail's
ledger without reading its files.

A ticket in any machine's ledger, this machine's included, is never placed again: `pick --title/--brief` exits 2 with
`not placed: ABC-123 is in m1's release ledger: released in 4.2 (m7/T623)`, and `delegate` refuses with `not sent:
...`; `--force` places it anyway. The keys checked are every ticket key in the title, or when the title has none the
first key of the brief (a brief also names tickets it only refers to); the project is not compared, as a Jira key
names one ticket everywhere. Verify work (`--verify`) still goes for a key only `built` or `bundled`, which the rail
waits to see verified; a `verified` or `released` key takes no work at all. A work finder that writes briefs for
open tickets asks `claim check` about each key first (below); `ledger list --fleet --json` returns every ledger at
once (`ledgers`, and `unread`: the machines that did not answer, whose ledgers are unknown). A machine on an older
toli publishes no ledger and holds nothing back.

Only the rail's own lead or its release jawans record its ledger: name `bin/toli ledger add` in the release brief,
with the state each ticket reached, at every step that moves a ticket (built, bundled, verified, released).

### Is a ticket free?

    bin/toli claim check <KEY>... [--task <id>] [--verify] [--json]   # exit 2 when any key is taken

Before a fix starts, and before a bug finder offers a ticket, ask about each candidate key once. It reads every
machine's published queue, this one's included, and answers per key:

- `taken: ABC-123 is open on m2: m2/T4 (queued ship)`: an open (queued, active or held) task is about the key, the
  same match `pick` and `delegate` refuse as "already on" (the first key of its title, else of its brief, and every
  other key of its title). The asking task is left out: `--task <id>`, else the jawan's `TOLI_TASK`.
- `taken: ABC-123 is in m1's release ledger: verified in 4.2 (m7/T623)`: a release ledger holds it (above);
  `--verify` asks for verify work, which still goes for a key only built or bundled.
- `free: ABC-123`: nothing holds it.

A machine that does not answer is read from the last snapshot seen from it (see "Unreachable machines"): its
holders end `[cached: <m> last seen <time>]` and a `cached:` line names it, so a free answer is only as fresh as that
snapshot. A machine never seen is listed as `not read`. `--json` returns `claims` (`key`, `free`, `holders`),
`cached` and `unread`. A claim made only in the ticket's own comments (another team or machine saying it took it) is
not visible here: read the ticket's comments too.

### Who changed the capacity

    bin/toli capacity set maxRuns=7 buildSlots=2 --reason "box at 100 C"   # change it and say why
    bin/toli capacity set maxRuns=default --reason "cooled down"            # drop a key: its default applies
    bin/toli capacity log [--lines <n>]                                      # the last changes, newest last

Several hands change `capacity`: you, the lead, a jawan sent to cool a hot box down, `bin/toli init` sizing the disk
floor ([disk.md](disk.md#the-floor-at-setup)), another machine's lead over ssh. Each change goes to
`logs/capacity.log` as one line: when, who, every key from its old value to its new one, and why. `capacity set` takes
`<key>=<value>` for the scalar keys (`maxRuns`, `buildSlots`, `cargoJobs`, `diskKeepGB`, `diskKeep`, ...), refuses a
value `bin/toli resources` would refuse (writing nothing), and needs `--reason`. Who is recorded as the jawan's task
when a jawan runs it, else "the lead or user on this machine"; `--by "<who>"` names someone else, such as the machine
whose lead asked for it. An edit made to `config/machine.json` directly is spotted by the minute tick and recorded as
`outside toli (config/machine.json edited directly)` with no reason, so no change goes unrecorded
(`state/capacity-seen.json` holds the capacity the log last recorded).

### Fleet health and work

    bin/toli fleet health [--json]            # every machine's CPUs, CPU use, load, RAM, swap, disk, with a TOTAL row
    bin/toli fleet work [--json]              # what every machine is doing: lead, jawans, open tasks, unpushed commits
    bin/toli fleet push [--json]              # every clone: branch, unpushed commits, ages, dirty files, blocked pushes
    bin/toli fleet questions [--json]         # every open question across the fleet, one numbered list
    bin/toli fleet releases <project>@<machine>... [--health <project>=<url>]...   # where each project's releases stand
    bin/toli fleet say "<text>" [--key <key>] [--os <uname>] [--to <m,...>] [--wait <s>]   # type into other leads
    bin/toli fleet start [--session <s>] [--window <w>] [--message "<text>"] [--attach "<cmd>"] [--os <uname>]

These read every machine at once, this one in its toli root and every other over ssh in its own, with one POSIX `sh`
script of plain tools (`sysctl`, `vm_stat` and `top` on macOS; `/proc`, `nproc` on Linux; `df`, `git`, `tmux`) and
the `bin/toli` commands every release has (`lead status`, `task list --json`, `runs --json --active`), so a machine on
an older toli answers in full. Each machine has 20 seconds (`say` has its `--wait`, `start` the time it waits); one
that does not answer, or takes no inbound ssh, is shown as unreachable with the reason, and the rest still show. Only
`fleet say` and `fleet start` change anything, and only a lead runs them: a spawned jawan (`TOLI_ROLE=jawan` or
`TOLI_TASK`) is refused both before any machine is reached, with "report to your lead; the lead uses bin/toli talk".

`fleet health` prints one row per machine: CPUs; CPU used (the busy share over a one-second sample); the 1-minute
load and its share of the CPUs; RAM, swap and the disk holding the toli checkout as used / total GB. The TOTAL row
sums each column over the machines that report it (CPU used is weighted by CPUs). A machine ssh cannot read but that
answers its status over HTTPS (a paired peer, [peers.md](peers.md)) shows what that status has: CPUs, load, RAM and
free disk, with `?` for the rest.

`fleet work` prints a block per machine: its lead (the tmux pane running a harness in the toli root, the last line
of that harness's status, the interactive session's pid, the lead service, and how long ago the lead last acted: its
`lead status` `last activity:`, a headless turn or an ack), the jawans running now with task id,
project and title (spawn runs, and native subagents whose harness still reports them), and per project the queued,
held and active tasks plus the clone's branch: commits not on origin's branch of the same name (else its upstream),
when this clone last pushed it and the age of that branch's tip on origin. Projects with no open task and nothing
unpushed are left out.

`fleet push` lists every clone under `projects/` on every machine: branch, commits not on origin, the age of origin's
tip and of the oldest unpushed commit, uncommitted files, and `yes` under Blocked when the project's newest jawan
report (`data/projects/<p>/reports/`) has a line saying its push is blocked; those lines follow the table.

`fleet questions` lists every machine's held tasks (each one's Needs-you item: question, numbered options, the
recommendation and what waits on it, with the `task answer` line that answers it) and this machine's unread inbox
items that ask something, numbered in one list, this machine first. A question held on two machines (a delegated
task and its delegator) is listed once, naming the other.

`fleet releases <project>@<machine>` reads the project's clone on the machine that cuts its releases: the newest tag
and its age, commits on `origin/<main>` since it, origin branches with `nightly` in their name holding commits main
lacks (pushed, not merged), a cut in progress (a `release/*` branch not merged into main, or a running
`--work release` jawan), and, with `--health <project>=<url>`, the version the deployed app's health endpoint
reports (the first `version` field of its JSON). Nothing is fetched: origin's refs are as of that clone's last fetch,
whose age is shown.

`fleet say "<text>"` types the text into every other machine's lead pane (a harness in the toli root inside tmux) and
submits it with that harness's submit key, the one key `fleet start` uses too (`submitKey` in
`src/harness/harness.ts`): `C-s` (Ctrl+S) for an omp lead, the fleet's omp submit key (`tui.input.submit` in
yuyudhan-dotfiles `omp/keybindings.yml`, where Enter is a newline), which sends at once when the lead is idle and
steers into its running turn when it is busy. Claude Code, Codex, Cursor, Grok and pi leads submit on `Enter`.
`--key` (a tmux key name) overrides it. A pane counts as ready once the harness has drawn its status bar below the
shell's echo of the command that started it (a powerline prompt draws a bar line of its own); with that line off
screen (scrolled off, or a lead started as `omp -c`) only omp's own bottom counts, its bar line right above its `╰─`
input line, and a lead on another harness is not typed into. The key is pressed again every 3 seconds while the
text still sits in the input at the bottom of the pane, as omp keeps it while it is still starting. Each machine has
`--wait` seconds in all (default 60): waiting for a ready lead, typing, submitting
and reading back; the last 15 of them are kept for the ssh connection, the last press and reading back. Each
machine's line prints as soon as that machine answers: `ok received`, `skip` (another `--os`, or no inbound ssh),
or `fail` with why (unreachable or no answer within `--wait`, no lead in tmux, typed but not submitted, typed but not
confirmed); the command exits 1 when any machine failed. `--os Linux` (or `Darwin`) limits it to machines whose
`uname -s` matches, `--to <machine,...>` to the machines named.

`fleet start` brings the leads back after a reboot: on every other machine with no lead pane it opens a tmux session
(`--session`, default `toli`; a new `--window`, default `lead`, when the session exists) in the toli root, runs
`--attach` there first when given (a shell command that opens a terminal attached to the session, such as a terminal
emulator on a desktop workspace), starts the harness (`--harness`, default omp; the command line itself is submitted
with `Enter` to the shell), waits up to 90 seconds for its status bar (drawn below the shell's echo of that command,
as `fleet say` checks) and types `--message`, submitted with the harness's submit key (`C-s` for omp, `Enter` for the
others; `--key` overrides) and pressed again for up to 60 seconds while the message still sits in its input. A
machine whose lead already runs is never touched. The HTTPS peer listener is not `fleet start`'s: the lead service
starts it and keeps it up ([peers.md](peers.md)). A second supervisor, such as the `toli-peer-serve` unit
`fleet start --listener` started before 0.5.42, loses the listener lock to the lead service's listener and restarts
every few seconds; stop it with `systemctl --user stop toli-peer-serve; systemctl --user reset-failed toli-peer-serve`.

### Heavy-build slots

    bin/toli build-slot -- <command...>       # run a heavy build in one of this machine's build slots

Many cargo builds at once make every one of them slow, and slow builds hit time limits. So each machine has
`capacity.buildSlots` heavy-build slots (default `max(1, floor(cpus / 6))`: 3 on 18 cores, 1 on 4), and
`capacity.cargoJobs` (default `max(1, floor(cpus / buildSlots))`: 6 on 18 cores, 4 on 4) compile jobs per slot, so
all slots busy use about every core once. Setting either key in `config/machine.json` overrides its default.

`bin/toli build-slot -- <command>` takes a free slot, runs the command with `CARGO_BUILD_JOBS` at one slot's share,
`TOLI_BUILD_SLOT` set to the slot's number and `TOLI_BUILD_SLOT_HOLDER` to its holder's pid, and frees the slot when
the command ends. Otherwise the command gets its caller's environment as it is: toli runs Bun with `--no-env-file`, so
a project's `.env` / `.env.development` in the working folder never reaches it (T61). It refuses a command that never
ends after its build, a dev server or watcher, since it would hold
the slot until stopped while every other build on the machine waits (T3148: a `just dev` held one for 3 h 25 min):
a `dev`, `serve`, `watch` or `start` recipe or package script (`just dev`, `make watch`, `npm start`, `npm run dev`,
`pnpm dev:web`, `deno task dev`), a serving tool (`vite` but `vite build`, `next dev`, `trunk serve`, `cargo watch`,
`cargo leptos watch`, `nodemon`, ...) or any `--watch`, also behind `env`, `nice`, `nohup`, `time`, `npx` / `bunx`
and `sh -c`. Build under the slot (`bin/toli build-slot -- just build`), then start the app without it. A lower
`CARGO_BUILD_JOBS` the
caller set stands (`CARGO_BUILD_JOBS=1` for a crate whose rustc jobs do not fit the slot's memory side by side); a
higher one never raises the share. A value toli itself set and the caller inherited (a lead session's share, taken
once at its start and inherited by its native subagents; a jawan's) is not the caller's: `TOLI_SLOT_SHARE` records
the values toli set, and each slot recomputes those from the current `capacity.cargoJobs`, so raising it takes
effect at the next build (T4413). A value changed since toli set it counts as the caller's. The test harnesses get
the same share: `RUST_TEST_THREADS` (at least 2: at 1
libtest runs serially and prints each test's name before running it, and a test binary a test spawns inherits the
variable and writes onto that line; T3920) and
`NEXTEST_TEST_THREADS` are set to it, and `VITEST_MAX_WORKERS` (Vitest 4) and `VITEST_MAX_THREADS` /
`VITEST_MAX_FORKS` (earlier Vitest) to half of it, at least one (a jsdom fork takes about two cores, so a worker per
compile job would take nearly the whole box; T281), each unless the caller already set it, so a `cargo test`,
`cargo nextest` or `vitest` in a slot (a pre-push hook's included) never runs a test worker per core. A count the
caller set (the variable, a `--test-threads` flag) still wins; Vitest 4 lets its variables override a config's
`maxWorkers` and `--maxWorkers`, so a project that needs another count sets `VITEST_MAX_WORKERS` itself. Jest
has no environment variable for its workers, so a Jest suite keeps its own `--maxWorkers`; `NODE_OPTIONS` gets only
the heap cap below. When every slot is busy it prints
`waiting for a heavy-build slot (N busy), held by slot 1 (pid P in /dir)` once, naming each build holding a slot, and
waits for one; it never fails for lack of a slot. Waiters are served
in arrival order: each holds a numbered ticket in `state/build-slots/queue/` and only the oldest live one takes a slot
that frees, so a later build never passes an earlier one. A new number is past the queue's counter and past every
ticket in the queue, so a lost counter never puts a newcomer ahead of a waiter; a build that gives way to a
release-priority run (below) keeps its ticket, and once the run ends no build that came after it passes it. A
slot is a lock on `state/build-slots/<n>.lock` held by the
`build-slot` process, and a ticket is a lock held the same way, so a holder or waiter that is killed or crashes frees
its slot or its place in line at once. The lock files stay once made, one per slot number ever used (a `2.lock` on a
machine now at one slot is from when it had two); only the lock on a file says its slot is busy. A held slot counts
whatever its number: a build that took slot 2 before `capacity.buildSlots` dropped to 1 keeps the next build waiting
until it ends, and counts in `builds <busy>/<total>`. A waiter reads `capacity.buildSlots` again on every poll, so a
cap raised while builds wait is taken by the head of the line at once, and a lowered one stops new takes without
disturbing the builds that hold their slots (T2740). Inside a slot already, it runs the command at once in that slot:
a nested build never waits on its own slot, so `bin/toli build-slot -- sh -c 'bin/toli build-slot -- cargo check'`
takes one slot, not two. A process is inside a slot when its `TOLI_BUILD_SLOT` names a busy slot and its
`TOLI_BUILD_SLOT_HOLDER` that slot's holder (so a builder a test kit detached from the slot's process tree still
counts), or when a busy slot's holder (the pid in its lock file, or a cargo holding one through the rustc wrapper
below) is that process or one of its ancestors (so a layer that dropped the variables, such as `env -u` or a script
that rebuilds its environment, changes nothing). The cargo shim and the rustc wrapper ask the same question through
`build-slot`, and so does a detached holder (`build-slot --hold <pid>`, below) about the process it would hold a slot
for: one already inside a slot holds nothing and returns at once instead of queueing behind its own ancestor's slot.
`--hold`, `--cargo` and `--runner` name a process already running and take no command (`--runner` holds nothing,
below); one given after `--` is refused with a usage error, never silently dropped. A slot is busy only while its
holder holds its lock, so a `TOLI_BUILD_SLOT` left by a holder that died never skips the line, whether it names a slot
nobody holds now or one another build has taken since (T2276). A held slot whose lock file has no holder record (a
full disk kept the holder from writing it) still counts for a process whose variables name it and whose ancestors
include the holder `TOLI_BUILD_SLOT_HOLDER` names (T3257: on a one-slot worker with a full disk, a `cargo test`
through the shim held the slot and its rustc wrapper's `build-slot --cargo` queued behind it forever).

A gate's runner is detached from the `gate run` that starts it, and a `gate run` (or `push --gate`) on a tree whose
gate already runs attaches to that runner instead of starting one. Each caller records the slot it runs in, if any
(its nearest ancestor holding a busy slot, else the slot its `TOLI_BUILD_SLOT` and `TOLI_BUILD_SLOT_HOLDER` name).
While the runner waits in line, a caller that attached from inside a slot, such as `bin/toli build-slot -- just
check` joining another jawan's gate of the same tree, lends it that slot: the caller only waits on the gate, so the
runner leaves the line, says `runs in heavy-build slot N of a caller waiting on it` and runs the recipe there.
Before, the gate waited until the caller's slot had run nothing for the idle window and then took a second slot
beside it. The claim counts only while it holds: the caller still runs, the holder it names still holds that very
slot, and that holder is the caller or one of its ancestors, so a marker copied into an unrelated caller's
environment never lets a gate skip the line (T2948). A project set `--slot-at-heavy-step yes` waits for its slot at
its first heavy step as below and is not lent one this way.

A slot's command may itself wait on a lock of its own: a project's recipe under `bin/toli build-slot` (or a gate's)
that waits for the project's test-database lock, held by a plain `just test` elsewhere whose cargo, through the shim,
waits for that slot. Neither would ever move. So the first waiter in line watches each busy slot's command (every
process below the `build-slot` or gate process holding it; for a cargo the rustc wrapper holds a slot for, that cargo
and everything below it; and a compiler daemon's rustc compiling for one of them, see below) in the process table each
time it looks, and a slot whose command ran (on a CPU, runnable or in disk I/O; a process runs when any of its threads
does, read on Linux from `/proc/<pid>/task/*/stat`, since `ps` shows only the main thread and rustc, a test binary's
harness, mold and lld work on other threads while it sleeps) in at most 5% of those looks over the last minute does
not count: the waiter takes a slot numbered above `capacity.buildSlots` beside it and says so once, naming the slot,
its holder's pid and directory:
`heavy-build slot 1 (pid 4242 in /path) has run nothing for 60s, maybe waiting on a lock this build holds; building
beside it`. A command that sleeps, waits on a socket or a lock is idle; one that compiles, links or runs tests is not.
The slot stays lent while that build runs: once the idle command wakes, its next build (a cargo through the shim or
the rustc wrapper, a nested `build-slot`, the next step of a gate's recipe) waits for the build beside it to end,
saying `heavy-build slot 1 is lent to a build beside it (slot 2, pid 4343 in /path); waiting for it to end` and again
each minute it still waits (with `(N min so far)`), so the machine never runs more builds than it has slots. A lent
build's lock file records the slot and the holder it was lent beside (`"beside":[{"slot":1,"pid":4242}]`), so only
that holder's command waits for it, never a later holder of slot 1 (T2668: a build lent beside a slot's previous
holder held up its next holder, itself lent beside that build, and each waited for the other at 0% CPU forever).
While it waits it marks the slot woken (it holds a flock on `state/build-slots/woken-<slot>-<pid>.lock`): a woken
slot never counts as idle to a waiter in line, so no waiter is lent it again and the wait ends once the builds lent
already do (T2620: before, the slot's whole process tree looked idle while its build waited, so each lent build that
ended let the next waiter in line be lent the same slot and the build waited on that one in turn, for an hour). It
stops waiting when that build has itself run nothing for the idle window (it may wait on something the woken command
holds), or for five windows when that build is itself woken and waiting in turn, saying so with the same `has run
nothing` line; and it never waits for a lent build that runs inside its own slot's process tree, or whose holder is
gone, saying which and why, so neither ever deadlocks. A cargo the idle command had already started and that never
left the slot's processes (its test binaries running on) goes on.

A project's push check takes one slot for its whole run the same way, because its recipe may call cargo directly
(a `just` recipe, a hook that resets PATH), where the cargo shim below never sees it: a gate's runner
(`bin/toli gate run`, `bin/toli push --gate`, [delivery.md](delivery.md#gates-long-checks-run-once-per-tree)) runs
the recipe in a slot, and `bin/toli push` in a project with a pre-push hook runs `git push`, and so the hook, in one,
unless the hook declares the push light under its environment (`# toli-light-push: NAME=VALUE`) or once its gate
passed on the pushed commit's tree (`# toli-light-push-after-gate: <recipe>`, decided before the push queues,
[delivery.md](delivery.md#gates-long-checks-run-once-per-tree)), or declares it takes its slot at its first heavy
step (`# toli-push-slot-at-heavy-step`: the push then runs as a `--slot-at-heavy-step` project's push does, below).
Cargo reads the slot's variables from the environment however it is reached, and a cargo, `build-slot` or gate the
check starts runs inside that slot at once. On Linux the whole check (the gate's recipe, or `git push` and so its
hook) also runs in the slot's memory-capped scope below, so every cargo it starts shares that one cap; the runner
still watches the recipe's own process tree for stalls. A live-stack project's checkout skips the slot here too.

A project whose check runs its heavy steps through `bin/toli build-slot --` (its cargo and test-suite steps, or its
cargo through the shim or the rustc wrapper) declares it with `bin/toli project set <p> --slot-at-heavy-step yes`.
Its gate runner and its `bin/toli push` then run the check without a slot, exporting their pid as
`TOLI_DEFERRED_SLOT`, so its cheap steps (guards, spelling, formatting, type checks, lint) never wait in line, and a
check that fails on one, or never reaches a heavy step, never queues. Its first heavy step asks the run for the slot;
the run waits in line once (`toli: waiting for a heavy-build slot (N busy)`), and the step itself, while it waits,
prints `toli: still waiting for a heavy-build slot (N busy)` on its own stderr every third of the gate's stall
minutes, at most five (every five minutes for a push). That line is the step's own output, so neither the gate's
stall check nor a watchdog the check wraps the step in (a hook that stops a step after N minutes without output,
N over five) reads the wait as a hang (T643). The run then pauses the stacks as any slot does and holds the slot,
so every later step runs in it without queueing again, until
the check ends or everything below the run has run nothing for the idle window (a hook waiting on a watchdog, `git
push` talking to the remote): it then gives the slot back, and its next heavy step asks for one again (T982: a push
held its slot through its hook's idle phases while builds queued behind it). Each heavy step runs at one slot's
share: a `build-slot --` step in its own memory-capped scope; a
cargo that bypasses the shim is recorded as held in the run's slot (`cargo-<pid>.held` naming the run, removed once
that cargo exits, so no later process given its pid rides the slot), so the rustc wrapper compiles its crates through
that slot's job pool, as for any cargo a holder holds a slot for. Every step, a test runner and its workers included,
runs with the Node heap cap a slot's build gets (`NODE_OPTIONS` `--max-old-space-size`, half the build memory cap),
as the whole check did before. The check's cheap steps run outside any scope. Order the check's cheap steps first, so
the slot is held only from the first heavy step on (src/fleet/heavy-step-slot.ts, T2257).

A `bin/toli push --gate "<recipe>"` holds the slot for its check once: its gate's runner holds it for the recipe, and
once the gate passed on the pushed tree, a pre-push hook that asks `bin/toli gate check` (and so skips its gate step on
that pass) runs as a `--slot-at-heavy-step` push does, for exactly the gated commit, instead of queueing for a second
slot behind builds that took the one the gate freed (T28). The hook runs with toli's build variables (the cargo shim
first on PATH, the rustc wrapper as `RUSTC_WRAPPER`, the Node preload), so a heavy step it still runs, a cargo through
`just` included, takes the push's slot at that step. A hook that never asks `gate check` reruns its gate step, so its
push still takes a slot for the whole hook.

On Linux with a systemd user manager, each build also runs in its own user scope,
`toli-build-<slot>-<pid>.scope` (slot 0 where flock is unavailable, pid of the `build-slot` process), started with
`systemd-run --user --scope --collect -p MemoryMax=<cap> -p MemorySwapMax=0`. The build cannot swap: without
`MemorySwapMax=0` a build at its cap pushed the rest of its memory into swap, and once the machine's swap filled
systemd-oomd killed the whole build anyway. There is no `MemoryHigh` below the cap: with swap off, a build past it
has only page cache to give back, and then the kernel throttles its allocations indefinitely instead of failing it
(two 8.5 GB rustc jobs sat frozen for over 100 minutes at a 90% `MemoryHigh` while the machine had 7 GB free). At
the cap the kernel reclaims the same cache and then kills, so a build runs at full speed up to its cap or fails at
once. An out-of-memory kill (the kernel at the cap, or systemd-oomd under memory pressure) then takes that one build,
not the terminal, tmux server or lead session that started it. The cap is `capacity.buildMemoryMax` in MB; 0: no
cap, still its own scope. Its default is each build's, not split over the slots (builds rarely peak together, and a
link step needs most of a cap at once):

    min(58% of RAM, max(RAM - 6144, RAM / 2))

that is 58% of the RAM, but leaving at least 6 GB for the system and one project's test stack where that still
leaves the build half the RAM: 18411 on a 31 GB machine, 38010 on 64 GB, 6144 on 12 GB, 4096 on 8 GB. An explicit
`capacity.buildMemoryMax` always wins, except for a project that declares a larger build memory need (`bin/toli
project set <p> --build-memory <MB>`, [projects.md](projects.md#build-memory)): its builds' scopes get that need when
the machine's RAM less its `capacity.minMemAvailableMB` can hold it, and are refused before they start when it
cannot. A Node tool the build runs (a bundler, a type checker, a test runner) gets
`NODE_OPTIONS=--max-old-space-size=<half the cap>`, added to the caller's `NODE_OPTIONS` unless they already set a
heap size (`--max-old-space-size` or `--max_old_space_size`); Node sizes its heap from the machine's RAM, not the
cap, so without it a heap grows until the cap's out-of-memory kill takes it. No cap, no heap size. A live-stack
checkout's builds, which run without a slot or scope, get none either. The build's exit code, or the signal that
killed it, is reported as without a scope. A nested build
(inside a slot, or in a process already in a `toli-build-*` scope) stays in its parent's scope; without
`systemd-run` or a user manager (crontab-only boxes, containers, macOS) the build starts as before. Inside the scope
`/bin/sh` creates `state/build-slots/scope-<pid>.started` and then execs the build; when systemd-run exits without it
(it could not make the scope: no user session bus over ssh, no lingering), the build never ran, so it runs once
without a scope after one warning line. A build that ran and failed reports its own exit code and is not run again.
The command reaches the scope exactly as written: systemd-run 254 and later expand `${name}` in a command line before
running it, so toli passes them `--expand-environment=no` (a gate line's `${port}` reached bash empty before, T5254).
toli itself expands no placeholder in a `build-slot` command or gate recipe; `$name` and `${name}` are the shell's.
A build in its scope compiles through an sccache server of its own: the scope's environment sets `SCCACHE_SERVER_UDS`
to `toli-sccache-<slot>-<pid>.sock` in the user manager's runtime dir, so the first compile through sccache starts
that server inside the scope, and toli stops it (`sccache --stop-server`) and removes the socket once the build ends.
sccache's server, not cargo, starts every rustc, so rustc lives in the server's cgroup: with the one shared server,
the first build to compile started it inside its own scope, and every later build's rustc ran under that first
scope's cap (a raised `capacity.buildMemoryMax` never reached it) until someone ran `sccache --stop-server` (T24). The
build's server shares the machine's cache folder, so its hits carry over; the shared server, which builds without a
scope still use, is never started from inside a build scope, and only it is trimmed and restarted at its cap
([disk.md](disk.md#sccache-at-its-cap)).
A command run in a slot (`bin/toli build-slot --`, the `git push` of a `bin/toli push` with a pre-push hook) that
gets SIGTERM, SIGINT or SIGHUP through toli stops with everything it started: toli reads its process tree, sends
SIGTERM to all of it (the received signal to the command itself too) and SIGKILL after 10 seconds to what is left, so
a pre-push hook's check never runs on, orphaned, after its push was stopped.
`TOLI_BUILD_SCOPE=off` turns the scope off. `systemctl --user list-units 'toli-build-*'` lists the running ones;
`systemctl --user show` on a scope already gone (`--collect`) reports the defaults (`MemoryMax=infinity`), not its cap.

`bin/toli spawn` puts toli's cargo shim (`bin/shims/cargo`) first on every jawan's PATH, gives it one slot's share of
the cores (`CARGO_BUILD_JOBS` at `capacity.cargoJobs`, and the test harnesses' worker variables above at the same
number unless already set) and makes toli's rustc wrapper (`bin/shims/toli-rustc-wrapper`) its `RUSTC_WRAPPER`, with
`CARGO_CACHE_RUSTC_INFO=0` (below). So every cargo it starts, the pre-push hook of a plain `git push` included, gets
the share however it reached cargo, and `cargo test` never compiles its doctests one rustc per core (rustdoc runs
one per test thread, past the rustc wrapper). A lead session started in toli's root gets the same variables for
itself, so the native subagents it starts (omp `task`, Claude Code's Agent tool), which inherit its environment, build
the same way: omp's toli extension adopts them into the omp process when it loads (any omp that is not a
`bin/toli spawn` jawan), and Claude Code's SessionStart hook writes them to `CLAUDE_ENV_FILE`, which Claude sources
before every Bash command; both read them from `bin/toli hook lead-build-env`. The shim sends the heavy cargo
commands (`build`, `check`, `test`, `clippy`, `nextest`, `run`, `bench`, `doc`, `install`, `rustc`, `rustdoc` and
their one-letter aliases) through `bin/toli build-slot`, inside a slot too, and runs everything else (`cargo
--version`, `metadata`, `fmt`, ...) straight away, with the first real cargo on PATH after the shim. `build-slot`
first refuses a build outside the clones, toli's task worktrees and toli's checkout
([disk.md](disk.md#builds-outside-the-clones)); inside a slot it then runs the command at once. A "real" cargo that
calls the shim back (a wrapper first on PATH that execs `bin/shims/cargo`) stops at once with `toli: cargo shim loop:
<wrapper> calls toli's cargo shim back`, instead of looping shim, `build-slot`, wrapper, shim without end (T467): the
shim drops `CARGO` from what it hands on (a real cargo sets it again for everything it starts), so an entry that finds
its own marks but no `CARGO` came back without a cargo running. Such a wrapper runs `$CARGO_HOME/bin/cargo` itself.

Only cargo/Rust builds take a slot (T3257, the user's rule of 2026-11-26): Go, TypeScript, Vitest, Jest, tsc, QA and
verify work never wait on one. Bun never does: `bun test`, `bun run` and every other bun command run straight away
beside the slots (T3216). Nor does a Node test runner. The environment still `--require`s a stable stub,
`~/.toli/preload/node-<hash>.cjs` (one per checkout; Bun ignores it), which loads toli's Node preload
(`bin/shims/toli-node-preload.cjs`) while that file exists and does nothing otherwise, so a session still carrying the
setting after the checkout moved to an older commit never fails to start Node; every hand-out of the variables
writes it first (`bin/toli hook lead-build-env`, a jawan's supervisor), as do `bin/toli self sync`, `bin/toli upgrade`
and `bin/toli commit`. When Node starts Vitest's or Jest's CLI, the preload still runs `bin/toli build-slot --runner
<its pid>`, which now returns at once without a slot (it waited in line before, T2259; a verifier on a Linux worker
had to clear `NODE_OPTIONS` to get past it), so every run, a one-file one, a folder or the whole suite, runs at once
beside the slots. Every other Node process returns from the preload at once: it hooks no module resolution, so a
project's missing module (a half-installed `node_modules`) fails exactly as it does without toli (T572). A cargo such
a run starts takes a slot of its own through the shim or the rustc wrapper. The preload and its stub are due to go
once T982's preload changes have settled.
A live-stack project's jawans run without the shim and the preload. The lead's native subagents inherit both with
the rest of the build variables (above).

PATH order alone is not enough: a login profile, a harness's shell snapshot or git (its exec path, in a hook) can put
`~/.cargo/bin` ahead of the shim, and that cargo then never sees the shim. The rustc wrapper catches it: cargo calls
it for every rustc it runs, whichever cargo PATH found, starting with its `rustc -vV` probe. Cargo caches that probe
in the build folder (`target/.rustc_info.json`), so a cargo with nothing left to compile (a `cargo test` that only
runs its tests and doctests) would never call the wrapper at all; `CARGO_CACHE_RUSTC_INFO=0` turns the cache off, so
the probe is every cargo's first act and the slot is taken before anything runs. Inside a slot (its holder among the
cargo's ancestors, as above) it goes straight on. Otherwise, on the `rustc -vV` probe of a cargo running a heavy
command, `bin/toli build-slot --cargo <pid>` takes the cargo's place in line and starts a detached holder (`build-slot
--hold <pid> --cwd <dir> --place <n>`) that waits in line at that place, so a holder that starts late on a loaded
machine never falls behind builds that asked after it (T982), takes a slot for that
cargo and writes `state/build-slots/cargo-<pid>.held`; the call waits (printing the same waiting line) until it
holds. Only the probe
ever waits: cargo runs it before it takes its build folder's lock, and every later rustc call runs under that lock, so
a call that waited there for a slot whose build waits for the lock would deadlock both. Later calls of that cargo, of
any cargo it starts (cargo-clippy's `cargo check`) and of its build scripts find the holder through their process
ancestry and go straight on, so a nested cargo reuses the slot and never deadlocks on it; a later call without a
holder (a cargo in a live-stack checkout compiling a registry crate from that crate's folder, or one whose holder was
killed) runs at once too. The slot is held for the outermost of the cargo processes right above the probing one that
run a heavy command, so `cargo nextest run` (cargo-nextest runs `cargo test --no-run`, then the test binaries itself)
keeps its slot while its tests run, not only while the inner cargo compiles. The holder frees the slot when that
cargo exits or is killed (it polls the pid), and a
killed holder frees it with its lock. The wrapper then runs the wrapper it replaced (an inherited
`RUSTC_WRAPPER`, else `[build] rustc-wrapper` in `~/.cargo/config.toml`, such as sccache), or rustc itself. Such a
cargo holds a slot but no memory-capped scope: it was already running when it reached toli.

A slot caps its cargos together, not each one: every cargo started inside it (cargo-clippy's `cargo check`, a build
script's cargo, and the cargo a test kit starts from each test binary through `$CARGO`, cargo's absolute path, which
never meets the shim) joins the slot and gets the same `CARGO_BUILD_JOBS`, so many of them at once would compile far
past the slot's share. Whoever takes a slot therefore sizes its job pool (`state/build-slots/jobs-<slot>/size`) at
`capacity.cargoJobs`, and the rustc wrapper makes every crate compilation in the slot take one job before it compiles
and free it after: the slot is `TOLI_BUILD_SLOT` (inherited, so a builder detached from the slot's process tree still
counts) or the slot of the cargo holder among the compilation's ancestors. A job is a file `<k>` holding the wrapper's
pid, made with the shell's noclobber and then written; a job whose wrapper died is taken over. A wrapper whose pid
write fails (a full disk) removes its job and compiles without one, and a job that names no pid for 2 seconds of a
waiter's passes (a writer that died between the create and the write) is taken over too, so an empty job file never
holds its job for good. Whoever takes a slot also frees its pool's jobs nobody holds before its build starts: one
naming a dead pid, and one naming no pid (empty or unparsable) last written over 5 seconds ago, so a slot's pool starts
whole rather than a job short for every wrapper killed mid-create (T4021). Probes (`rustc -vV`, the `___`
target-info crate) take none. A compilation waits only for a job, and every compilation holding one ends, so the
pool cannot deadlock; a cargo run from inside a compilation that holds a job (a proc macro that runs cargo,
`TOLI_BUILD_JOB` set) uses that job. A cargo with no slot (a live-stack checkout's) compiles without the pool.

The jobs count compilations, and cargo's jobserver (sized at `CARGO_BUILD_JOBS`) caps the codegen threads each
rustc starts, one per codegen unit, beside them. A compilation through the wrapper toli's replaced (sccache) loses
that cap: sccache's server, not cargo, starts the rustc, with the server's own jobserver of every core, so one crate
at a dev profile's opt-level 1 optimizes its 16 codegen units on 16 threads whatever the slot's share. A compilation
that holds a job and runs through such a wrapper therefore compiles as one codegen unit (`-C codegen-units=1`, after
cargo's own arguments): one codegen thread beside rustc's front end. rustc has no stable thread cap, so the units are
the lever; a compilation without such a wrapper keeps its units, as cargo's jobserver already caps its threads.

Whoever takes a slot writes its pid, the directory its build runs in and its `CARGO_TARGET_DIR` into the slot's lock
file (`state/build-slots/<n>.lock`), so the disk keeper never deletes the target a slot's build compiles into, even
between two cargo runs ([disk.md](disk.md#live-builds)).

A build started in a live-stack project's checkout ([projects.md](projects.md#live-stack-mode)) skips the slots, as
that project's jawans run without the shim or the wrapper, at the same share of jobs and test threads. Every heavy
build, that one or one holding a slot, pauses every live-stack project's stack auto-rebuild while it runs
([projects.md](projects.md#pausing-the-stack-during-a-build)).
`[build] jobs` in `~/.cargo/config.toml` holds the same per-slot number so hand-run cargo gets it too
(`bin/toli doctor` warns when the two differ). `bin/toli resources` shows the slots as `builds <busy>/<total>`
(`buildSlots` and `buildSlotsBusy` in `--json`).

#### Builds outside the slots

The shim and the wrapper reach only a cargo whose environment toli set. A cargo started with a reset environment
(`env -i`, a script that rebuilds PATH and unsets `RUSTC_WRAPPER`), from the user's own terminal, by another harness or
a lead's native subagent that never got the build variables, or inside a Docker container (its own PATH and
toolchain, a dev loop such as `watchexec -- cargo run`) compiles at full width beside the slots. toli cannot stop
such a cargo, so it counts it: before a waiter takes a free slot it reads the machine's process table (`ps -A`, every
user's processes, a Linux container's included; Docker Desktop's VM on macOS is out of sight) and counts each heavy
build outside the slots as a busy slot. A heavy build is a rustc (or clippy-driver, rustdoc) compiling a crate, the
probes cargo runs (`rustc -vV`, the `___` target-info crate) left out, grouped under the outermost cargo above it;
it is inside a slot when a slot holder is among its ancestors (the pid in a slot's lock file, or a cargo the rustc
wrapper holds a slot for). A stopped process and one in a frozen cgroup (a container a build paused with `docker
pause`) uses no CPU and is never counted, so a dev stack a build paused never holds up the next build; a build
waiting for a slot from inside an outside build (its build script's cargo) never waits for that build. The waiter
says what it waits for once:

    toli: counting heavy builds outside the slots as busy: pid 724445 `cargo build --release` in /work/app compiling a, b

`bin/toli resources` counts them in `builds <busy>/<total>` and names each (`buildsOutsideSlots` in `--json`, with
its pid, command, directory on Linux and the crates compiling), so a lead finds the build to stop or wait for. A
build outside the slots is seen only while it compiles: test binaries it runs after its last rustc, or a server it
started with `cargo run`, are not heavy builds. A wrapper whose rustc runs under its own daemon (sccache's server
starts every compilation its clients ask for, outside their process trees) is matched to the build that asks for it:
a daemon's rustc with no cargo above it belongs to the build whose process (the sccache client, the rustc wrapper)
asks for the same compilation, the same crate name and cargo `-C metadata` hash. So a build in a slot compiling
through sccache takes its one slot and never counts a second time as a build outside the slots (on a machine with two
slots it used to fill both, T2244), and its slot never looks idle while the daemon compiles for it. A daemon's rustc
for a build outside the slots counts with that build, the one its client's outermost cargo runs, never as a second
build (T982: a `cargo-llvm-cov` run outside the slots counted twice and held up the head of the line). A daemon's
compilation no build asks for counts as a build outside the slots of its own while it compiles. A live-stack
checkout's build, which skips the slots, counts as a build outside them while it compiles, so a build that wants a
slot waits for it.

#### Dev stacks and heavy builds

A dev container that rebuilds its project on every save (a backend under a file watcher, compiling inside Docker) is a
build outside every slot: beside a gate it doubles the load and fills the disk with its own target copy. A project
names such containers in its settings, one flag per way (see
[projects.md](projects.md#dev-stacks-that-rebuild-on-save)); toli never reads them out of the notes:

    bin/toli project set app --pause-during-builds app-frontend --stop-during-builds app-backend

While any command holds a slot (`bin/toli build-slot`, a gate or push check, a cargo the rustc wrapper holds a slot
for), each such container that runs is paused with `docker pause` (its processes freeze, its memory and data
stay) or stopped with `docker stop` (its processes end and free their memory, its data stays). A paused container
still holds its memory, so beside a build near its memory cap stop it instead; one set both ways is stopped.
The first holder in pauses or stops them, and the last holder out unpauses them or starts them again (`docker
start`), once no command holds a slot and none waits for one, so a queue of builds does it once. Containers are never
removed, and only those named are touched: a database is never paused or stopped. Nothing is paused or stopped that
is not running, and a container Docker cannot pause or stop is warned about and left running; the build still runs.

A command in a slot that tests against its project's stack is the exception: it needs the stack to answer, and a
paused container accepts a connection and never answers it (browser tests signing in hang on the session request).
So a command that is not cargo, run in a registered project's clone or task worktree (`bin/toli build-slot --
<command>`, a recipe that wraps it), and a gate or push check of a project keep that project's stack running: what
other builds paused or stopped of it is resumed when the command starts, and no build pauses it while the command runs
(`state/build-slots/stack-user-<pid>` names the project until that process is gone). Afterwards it stays running until
the next build pauses it. A cargo command in the checkout is a compile, and pauses the stack as before.

The names are kept in `state/build-slots/stacks.paused` and `stacks.stopped`. A failed resume prints
`toli: could not unpause <name>: <docker's error>; run \`docker unpause <name>\``(or`start`), keeps the name there,
and is retried when the next slot is freed and by the minute tick, which also resumes a stack a killed holder left
(a holder that is killed frees its slot with its lock, but cannot resume). A live-stack project's declaration is
handled per build instead: every heavy build on the machine, in a slot or in a live-stack checkout, counts in on it
([projects.md](projects.md#pausing-the-stack-during-a-build)), and the same freed slot and minute tick also resume
it after a killed build.

#### Release priority

    bin/toli project set <project> --release-priority yes   # --release-priority no turns it off

A release run competing with other projects' builds for the cores slows its gate. A project set
`--release-priority yes` (on this machine only, in `data/projects.json`) goes first: while one of its `bin/toli spawn
--work release` runs is running, a heavy build for any other project waits in line for that run to end, and says once
whom it waits for:

    toli: waiting for <project>'s release run <run id> to end (release priority) before a heavy build

It covers every way into the slots: `bin/toli build-slot`, the cargo shim and toli's rustc wrapper (so a native
subagent's plain `cargo` too), a gate's runner and `bin/toli push`. The run's own builds (their environment carries
its `TOLI_RUN_ID`, as its cargo, gate and push inherit it) and every build in the project's clone or task worktrees go
on as usual, as does a build already holding a slot when the run starts; a waiter whose turn comes while one runs
gives way again. A waiting build holds no slot, and its ticket names the run it gives way to: the release's builds
pass it while that run lasts, and once the run ends no build that came after it passes it, however late it notices
(T2321); a waiter's ticket is a non-blocking check, so the wait adds no lock ordering. It ends on its own once the run
is done, failed or killed, and a run whose supervisor is gone (a crash, a reboot) holds nobody back even before the
tick records it as failed. A build in a live-stack checkout, which skips the slots, is not held back.

## Work on another machine

No machine starts a jawan on another. Work for another machine goes to its lead, which dispatches its own jawans
([sardars.md](sardars.md)):

    bin/toli delegate <machine> "<title>" --brief <file> [--project <p>] [--for T<n>]   # a task in its backlog
    bin/toli talk <machine> ["<words>"]          # attach to its lead conversation, or send it a message
    bin/toli lead install|status|attach          # this machine's lead service
    bin/toli task list --fleet [--cached]        # the shared list of every machine's tasks (<machine>/T<n>)
    bin/toli task answer <machine>/T<n> "<words>"   # answer a held delegated task; forwarded to its owner

A delegated task reports done, held or dropped back to the delegating machine's inbox by itself. A jawan's outcome
goes only to its own machine's inbox. `bin/toli remote` (every form, `remote auto` included) refuses and points to
`pick` and `delegate`; `bin/toli exec` refuses a prompt from another machine. Jawans started by `remote` before the
cutover still finish, save their output in `data/projects/<p>/runs/` (or `data/remote/`) and report as before.

## Oversight

    bin/toli fleet check [--json] [--wake | --dry-run] [--local]

Nothing may sit idle silently, away mode (`/afk`) included. Two checks run from the tick, whatever a job prompt says:

- **Active tasks with no live run.** An active task whose recorded run ended `oversight.staleTaskMinutes` ago
  (default 15) is stale: a `bin/toli spawn` run no longer queued or running, a run started by `bin/toli remote
--task` before the cutover whose saved output says it finished after the task's jawan was recorded, or no jawan
  recorded at all. A task delegated with `--for` counts as active with the fleet id as its jawan. A native harness
  subagent is stale once its harness reported its end or it died with its lead session; one recorded outside a
  lead session is stale too once it stopped reporting it running or never reported it running (docs/harnesses.md
  "Jawan slots"). A lapsed report from a live lead session never makes it stale (T1820). A subagent recorded outside
  a lead session whose reporting omp exited without its end died with that session: `fleet check` lists it as `died
with its lead session (omp pid <pid> is gone, no end reported, no live run)` with a re-dispatch command that names
  its recorded workspace to keep (it may hold uncommitted work on a detached HEAD). The tick does not restart it
  (only on an idle machine, as for one that stopped reporting) and never deletes that worktree (T5047). The digest's Next block lists stale tasks first, with the run's last report line and
  any answer recorded since that the task waits on: its own, a hold whose `--blocks` names it, a hold escalated from
  one of its delegations, or one its last report line names (never another task's answer merely in the same
  project); every tick posts newly stale ones to the inbox once per ended run, so the lead gets a `[toli wake]` naming
  them. A task
  answered less than the grace minutes ago is not stale: its lead dispatches it in the turn that recorded the answer
  (`task
answer` posts no wake of its own; only an answer forwarded from another machine's lead does). Recording a new jawan
  (`task start --agent`, `spawn --task`) clears it. A task is live while the run it names, or the latest run of that
  run's resume or replace chain, is queued or running, even when that run carries no task id (`task start --agent`
  also records the task on a run spawned without `--task`).
- **Jawans that died are re-dispatched.** Before posting, the tick re-dispatches a stale task whose jawan died rather
  than ended: a `bin/toli spawn` run whose harness was killed by a signal toli did not send (a reboot, an OOM killer)
  or whose supervisor died with its harness (`the supervisor exited without recording an outcome`), or a native
  subagent that died with its lead session, about `oversight.staleTaskMinutes` (15) after it died, or after the task's
  latest delegation came back (done, dropped or handed back), whichever is later: that result wakes the lead, which
  acts on it first. A native subagent that ended with its own end report finished, even when its lead keeps its task
  active (verify slices out, say): the tick never re-dispatches it, and the digest's Next block and the stale-task wake
  list it as `is active, jawan <id> finished <when> (state/agents/<id>.json): close or re-dispatch` for its lead to
  close or re-dispatch. An omp subagent whose omp still runs is parked in that session,
  not dead (it waits on a verify, or that session can revive it by messaging it): the tick never re-dispatches it and
  posts it to the lead instead, naming the omp pid to revive it in (`is parked in its lead session (omp pid <pid>)`).
  Nor does it re-dispatch a task that waits on something (`task wait`), including a wait recorded after the tick read
  the backlog, or a task closed (`task done`, `task drop`) after the tick read it. A spawn run is continued with
  the same brief (its omp session resumed, else a fresh run with a RESUME section), a subagent's task gets a spawn run
  of its brief (`data/projects/<p>/briefs/T<n>.md` or `T<n>-*.md`; without one it stays with the lead) with a
  `RE-DISPATCHED` section; either way the answers recorded since are added. A verify brief (`Work: verify`, or a
  `T<n>-verify*.md` file) is never spawned for a task that is not verify work: it checks the work from a machine that
  did not build it, and here it would run in the builder's own clone, so the task stays with the lead. A task with a
  delegation still out (a slice or the task delegated away, not yet done, dropped or handed back) waits on it and is
  never re-dispatched, whatever its own agent did. Each re-dispatch is recorded
  (`state/redispatched.json`): when that re-dispatched jawan dies again within 60 minutes, or the re-dispatch cannot
  start, the task is held with a question in `bin/toli needs`. A re-dispatched jawan that worked longer before it died
  (a long-lived release rail between reboots), or a jawan the lead started after toli's re-dispatch, died a fresh death
  and is re-dispatched again. A spawn run that ended on its own (done, failed on its harness, `run kill`), a subagent
  that stopped reporting, a machine marked full (`lead full`) and `lead.dispatch` "subagents" are left to the lead as
  before. So is a task reopened after it closed (`task start --reopen`, a hold, a new delegation for it): its follow-up
  goes to a subagent by message or in a new brief, and its brief file is the round that closed, so the tick never
  spawns it for the reopened task, with or without `--agent`, nor continues a run started before the reopen; the
  stale-task wake names it. The tick logs each one (`T<n>: re-dispatched as <run> (queued)`,
  `T<n>: held, its re-dispatched jawan died too`). A task answered after its jawan stopped (by the user, or by its
  delegator for delegated work) is its lead's: the answer woke it, and the tick neither re-dispatches it nor holds it
  again with the same question once the answer's grace runs out. A dead run whose task already has a live run (the
  lead's `spawn --task` after it died) is not continued (the tick log says
  `T<n>: not re-dispatched: T<m> already has a live jawan: <run> (<status>)`). Another active task naming that dead
  run as its agent stays listed as having no live run, with a hint naming the other task's live run
  (`its last run worked on T<m>, which has live run <run>`), since that run's brief may cover only its own task. A
  loop or helper that holds something for a task's
  jawan (a release train's clone, lock or phase) asks `bin/toli task alive <T-id>` before it keeps holding it: exit 0
  while a live jawan works on the task, 1 with the reason (`agent <id> ended at <time>`) when none does, `--json` for
  `{ id, live, why }`.
- **A machine that stopped working.** With queued or active work (not waiting on something, or waiting only on a
  free slot here: below) and no agent activity
  for `oversight.idleMachineMinutes` (default 30; activity is a jawan run running, started or ended, a subagent's
  report or a lead turn), the tick also takes a subagent that stopped reporting as dead and re-dispatches it as above.
  When no lead lives there either (no interactive session, attach or headless turn on record, and no harness process
  whose working directory is the toli root, so a lead started by hand in tmux counts too; a headless run in print mode,
  such as a jawan or `bin/toli exec`, and a harness's own helper such as `omp __omp_worker_daemon` are no lead), it
  alerts once per idle spell:
  an inbox item, forwarded to the coordinator on a worker, and the same message to every machine that delegated
  waiting work (`m1: no agent activity for 31 min with 2 tasks waiting, and no live lead session`). toli never kills
  or signals a live omp; starting the lead stays with `bin/toli fleet start` or `bin/toli lead attach`.
- **Rate and usage limits back off.** A spawn run stopped on a rate/usage limit (after its one retry on a fallback
  model) is resumed by the tick after a back-off: 30 minutes after it stopped, doubling for each limit stop in a row up
  to 4 hours, as often as it takes and never held (`T<n>: resumed as <run> (queued) after a 30-minute back-off from a
rate/usage limit`).
- **Tasks that wait.** `bin/toli task wait T<n> --on "<what>"` marks an active task as deliberately waiting (a
  deferred spawn, a push, another task). Next names it as `waiting on <what>` after the stale tasks, never as a
  re-dispatch; the tick and `fleet check` leave it out (unless it waits on a free slot here, below), and `task list`
  (`--fleet` too) shows `(waiting on: <what>)`
  on its line. A held task takes a wait too and stays held, its question still in Needs you; a done or dropped one is
  refused, naming `task start --reopen`. Recording a new jawan or holding the task ends the wait. A machine's own
  helpers that defer or trigger work call it for the tasks they hold back. Its native subagent still counts as a
  running jawan (`resources`, `fleet queues`, `fleet work`, and so `fleet check`'s idle test) while the subagent's own
  report says it runs, so a jawan that records what it waits on while it works is never taken for idle
  (docs/harnesses.md "Jawan slots").
- **Waits on a free slot are queue.** A task parked only until a jawan slot frees here waits on capacity, not on
  something else. Its `--on` text says so when, trimmed and in any case, it (1) starts with `slot`, or with
  `free slot` optionally after one `a`, `the` or `next`, with at most one word of letters and digits between `free`
  and `slot` that is not a non-jawan slot kind (`build`, `ci`, `cpu`, `deploy`, `gpu`, `meeting`, `release`,
  `review`, `test`); (2) then ends, or goes on with `:`, `;`, `,` or `(` (spaces allowed before) or with the word
  `after`; and (3) nowhere names another fleet machine as `on <machine>`. So `slot`, `slot: after T610`,
  `slot (3/3 busy)`, `a free slot`, `next free web slot, after T610` count, and `slot 3 on m3`,
  `next free slot on m3`, `slot (3/3) on m3`, `slot machine`, `slots`, `a slot`, `the next free slot` and
  `a free gpu slot` do not (src/records/slot-wait.ts holds the same rule as a regular expression). Such a task counts
  in the machine's queue (`slotWaits` in `resources --json`, `queue 14 (3 queued + 8 waiting for a slot, ...)` in
  `fleet queues` and `resources`), so `pick`, `fleet queues` and the balancing pass see it, and the pass offers it to
  a lighter machine with `--for T<n>`, so the taken offer marks the task delegated away. A slot wait has no own
  jawan, even if it still names an earlier subagent, so that delegation is never a slice (below): the task works
  through it and closes with it. `fleet check` and the
  idle-machine watchdog take the same slot waits as the queue. A wait on a person, a release, a push or another
  machine is not queue, nor is a held task, one a live run here works on (that counts as the run) or one delegated to
  another machine and open there. A machine on an older toli publishes no `slotWaits`; its `depth` stands as it
  reported it.
- **Work held on another machine.** `bin/toli delegate <machine> ... --for T<n>` on a task that keeps its own jawan
  (a slice) sets the wait itself: the task waits on `<machine>/T<m> (delegated)`, since the delegated task reports
  back here. Once that delegation is done, dropped or handed back, the task waits on the newest slice still out, or
  on nothing, and its own jawan is judged again (a dead one is listed for a re-dispatch). A task whose jawan is a
  label naming another fleet machine or paired peer (`<machine> coordinates (talk 19:20)`) waits on that machine
  (`waiting on <machine> (agent: <label>)`): the label is no jawan here. `task wait T<n> --on "<machine>"` records
  any other work another machine holds.
- **Idle machines.** `fleet check` probes every machine (as `fleet status` does) and reads each reachable one's own
  backlog (`fleet check --local --json` over ssh). A reachable machine with no running jawan (no `bin/toli spawn` run
  and no native subagent, as `fleet queues` counts them) while queued work, or a stale active task, exists for a
  project cloned there is idle; every machine's stale tasks are named too, and so is every machine whose peer
  listener is configured (`peer.listen`) but down or stuck on a replaced runtime
  ([peers.md](peers.md#the-listener)). `--wake` posts the findings as one batched inbox item, only when there is
  something to act on. The coordinator's tick runs `fleet check --wake` every `oversight.fleetCheckMinutes` (default
  60), detached when other machines must be reached over ssh, in-process on a lone machine.
- **A blind check.** When more than half the machines are unreachable or their backlog cannot be read, the check
  says so first and is never "all clear": `fleet check at <time>: BLIND: 9 of 15 machines not checked (<names>), ...`
  (`--json`: `blind`), followed by each machine and why, and `--wake` posts it
  (`fleet check: BLIND, 9 of 15 machines not checked`), so the lead finds out why the fleet cannot be reached (ssh,
  VPN, a machine asleep, a swapping or overloaded coordinator) before it trusts any fleet answer. `fleet status`
  starts with `BLIND: N of M machines not measured (<names>)` in the same case. One or a few machines down is not
  blind: the check's all clear then names them as `not checked`.
- **Buried work.** Each machine's part of the check (and the digest's Next block, from the same
  src/records/buried.ts) adds what nobody moves, one line each: `resume now:` for an active task answered after its
  last dispatch with no run since, and for a held task whose answer is recorded; `re-home:` for a delegation whose
  owner is removed or unheard for 2 hours ([sardars.md](sardars.md#delegation)); and `child closed:` for an active
  `--for` task whose delegations all closed. The check lists them under `Buried work` (`--json`: `buried`), and a task
  one of these lines names gets no stale line too. The digest's Next block shows five stale lines; one
  `N more orphans (T<a>, T<b>)` line after them counts the other active tasks whose last run ended with no task update
  since, so a task shown as stale is never listed as an orphan too. The check lists every stale task, so it has no
  orphans line.

Both intervals live in `config/machine.json` (defaults shown):

```json
{ "oversight": { "staleTaskMinutes": 15, "fleetCheckMinutes": 60, "idleMachineMinutes": 30 } }
```

### Landing guard

Work that is pushed, done, bundled or left in a clone must reach its project's integration branch, or be named until
it does. A project opts in with its integration branch and, optionally, the machine that lands work there (its rail)
and whether it lands by PR only:

    bin/toli project set <p> --integration-branch <branch> [--rail <machine>] [--pr-only yes]

Each `fleet check` (the hourly one included) then reads, per such project:

- **Remote branches** of origin matching `oversight.landingBranches` (default `toli/*`, `fix/*`, `wf/*` and
  `<project>/<machine>/*`; `*` matches anything, `<project>` the project's name, `<machine>` one path segment) or
  naming a task id (`scratch/T14-x`) whatever the patterns say,
  with commits not in the integration branch. The rail reads its own clone, fetched first; without a rail, the checking
  machine reads its clone. A branch counts as landed when git sees it merged, when every commit's patch (what
  `git cherry` compares) or subject is in the integration branch (a squash merge lists them), or when its tip sha or
  its ticket key (`ABC-123`, from the branch's last segment or a commit subject) appears in the integration log. Its
  owner is the task here that made it, else a branch segment naming a fleet machine, else the machine that asked for
  its last push (`data/pushes.jsonl` `--by`/`--for`, reported by the machine that pushed).
- **Local work** in every machine's clone of the project and every worktree of it (`git worktree list`): local
  branches and detached worktrees with commits no remote branch holds, with their uncommitted files, and worktrees
  with only uncommitted files.
- **Done and dropped tasks** whose recorded commit (`task done --commit`) is not in the integration branch and on no
  branch above.
- **Parked files** in `data/projects/<p>/` `bundles`, `outbox`, `patches`, `inbox-patches`, `salvage` and `parked`: a
  bundle with a tip in no remote branch, a patch that neither reverse-applies to the integration branch nor has every
  subject in its log.

What it does, once per tip sha (a moved tip acts again), at most `oversight.landingActionsPerRun` (default 10) actions
per run, oldest first, for work older than `oversight.landingGraceHours` (default 4) since it was pushed or its task
done:

- A branch or task with a verify pass on record (a done task's own note `verified: ...` or one with `PASS`, naming the
  branch or tip, or the task that made it; a handback or drop note, a `PASS` only inside quotes, a dropped task or a
  delegation's copied note unless that delegation is done count as none) is offered to the rail with
  `bin/toli talk <rail> "landing offer: <project> <branch> <sha> verify PASS by <machine>: <evidence> ..."`.
- Without one, a verify goes to a machine other than its owner and the project's rail (`bin/toli delegate <machine>
... --verify`, the brief in `data/projects/<p>/briefs/landing-verify-*.md`), which records its verdict with
  `task done --note "verified: ..."`
  or `--note "verify GAPS ..."`. Once that task is done or dropped in the verifier's task list as last copied here
  (`state/fleet-tasks/<machine>.json`, refreshed by `bin/toli task list --fleet`), a pass is offered as above and
  anything else (gaps, no verdict, a drop) settles the tip: it is no longer named (`verify-returned` in `--json`).
- A PR-only project's branch with no open PR gets a PR-needed line to the rail (else the owner) instead: never an
  offer, never a merge.
- Local-only commits older than `oversight.localOnlyHours` (default 2) are told to their machine; uncommitted files in a
  worktree with no such commits are named once the newest change is that old (never told: the files may be in use).
  Local-only commits handed to the project's rail are not chased: when an open task of their machine (its backlog, or
  its task list as last copied here) names the tip in a note and works through a delegation (`delegate --for`, or a
  slice) to a task on the rail that is not done, dropped or handed back, they are named once, and not again for that
  tip: `landing: <project> <branch>@<sha> owner <machine> with rail <rail> since <date> (<rail>/T<n>)`.
- Work held on purpose is not chased: when a task with status `held` on this machine, the work's owner or the project's
  rail (each owner's task list as last copied here) is the task that made the work, delegated or sliced it out, or
  names its tip or branch in its commit, title or a note, nothing is offered, verified or asked for it; it is named once
  per tip and hold, `landing: <project> <branch>@<sha> owner <machine>/<task> held: <the hold's question> (<machine>/T<n>)`
  (`held` in `--json`), and chased as above once that task is no longer held. To hold work by decision, hold a task
  that names the branch or tip (`bin/toli task note`, then `bin/toli task hold`).

Offered or asked work still not landed `oversight.landingStuckHours` (default 12) later is named in the check and the
hourly update, one line each, until it lands or is retired with `bin/toli task done <task> --note "retired: <branch or
sha>: <why>"`:

    landing: <project> <branch>@<sha> owner <machine>/<task> offered 13 h ago, rail <machine>
    landing: <project> <branch>@<sha> owner <machine> local-only in <path>: 3 commits, oldest 5 h old
    landing: <project> uncommitted in <path> owner <machine>: 2 files, last changed 3 h ago
    landing: <project> patch data/projects/<project>/patches/<file> on <machine>: neither reverse-applies to ...
    landing-blind: <machine> (<why it was not read>): last known 2 h ago: <its lines>

A machine that cannot be read is named `landing-blind` with the work last known on it. The guard only reads git
remotes (the rail's `git fetch origin` aside): it never pushes, merges or deletes a branch. Its records live in
`data/landing.json`; `fleet check --dry-run` reads only (no fetch, talk, delegation or record) and lists each action as
`would ...`, and `--json` carries all of it under `landing` (null when no project has an integration branch).

```json
{
    "oversight": {
        "landingGraceHours": 4,
        "landingStuckHours": 12,
        "localOnlyHours": 2,
        "landingActionsPerRun": 10,
        "landingBranches": ["toli/*", "fix/*", "wf/*", "<project>/<machine>/*"]
    }
}
```

### Low battery

A machine the others depend on going to sleep stops them all: the coordinator holds every machine's inbox, holds and
fleet checks, and a machine may host a service others go through (an auth broker every machine's AI uses). Every tick
reads such a machine's battery (`pmset -g batt` on macOS, `/sys/class/power_supply` on Linux). While it is
discharging under `battery.alertPercent` (default 30) it posts one inbox item, forwarded to the coordinator on a
worker, and repeats it at most every 15 minutes while it stays so:

    m1 on battery at 27%, discharging: plug it in; every machine's AI goes through it

Plugged in (charging, full, or AC attached and not charging) the spell ends, and the next one alerts at once. A
machine with no battery, and a worker nobody depends on, never alerts. The hourly `fleet check` lists the same line
under `On battery, discharging (plug in):` (`--json`: `battery`), and posts it even when nothing else needs the lead.
The coordinator alerts by itself; a worker does when its `battery.serves` says what goes through it, and that text
ends the line (the coordinator's default: `it is the coordinator, every machine's inbox, holds and fleet checks go
through it`):

```json
{ "battery": { "alertPercent": 30, "serves": "every machine's AI goes through it" } }
```

## Rebooting the fleet

    bin/toli fleet reboot [--drain [--wait <minutes>] [--back <minutes>]] [--self] [--json]
    bin/toli fleet drain pause [--minutes <n>] [--json] | status [--json] | resume [--json]

A reboot ends whatever runs on a machine: rebooting every machine at once mid-gate loses every jawan run, gate and
push check in flight. Rebooting stays on the user's word. `fleet reboot` reboots every other machine in
`config/fleet.json` in one wave (`--self` adds this one, rebooted last), and prints what it cut: the gates, push
checks and jawans still running then, and any machine it could not read. With `--drain` it first:

1. **Pauses dispatch** on every machine of the wave (`fleet drain pause` there, `state/dispatch-pause.json`): as under
   a disk hold, queued jawan runs stay queued, a new one queues (`spawn --now` starts it anyway) and the tick starts
   no scheduled job, while running work goes on. A machine it cannot pause (unreachable, or an older toli without
   `fleet drain`) is still rebooted, and named as cut (`not drained: <why>`).
2. **Waits** for the running gates (`gate run`, `push --gate`, the pre-push hook) and push checks (no-mistakes runs
   whose worktree is still there) to finish, reading every paused machine every 30 seconds, for at most `--wait`
   minutes (default `reboot.drainWaitMinutes`, 30). It prints what it waited on, and whether all finished or the
   bound ran out. Jawans are not waited for: they are named as cut, and the oversight re-dispatches a jawan a reboot
   killed ([Oversight](#oversight)).
3. **Reboots** the wave at once: each machine runs `reboot.command` (default `sudo -n shutdown -r now`, so it needs
   passwordless sudo for `shutdown`) detached, 10 seconds after it answers.
4. **Resumes dispatch** on each machine as it answers on a new boot, within `--back` minutes (default 10), and at once
   on one whose reboot did not start. One still on its old boot at the bound did not reboot: it resumes and is named
   `not rebooted`. A pause belongs to the boot it was set in, so a machine that comes back later resumes by itself,
   and a pause nobody lifts lapses `--wait` plus `--back` plus 30 minutes after it was set.

Leads in tmux do not come back by themselves: `bin/toli fleet start` starts them. `fleet drain status` shows one
machine's pause and the gates, push checks and jawans running there; `fleet drain resume` lifts its pause by hand.

```json
{ "reboot": { "command": "sudo -n shutdown -r now", "drainWaitMinutes": 30 } }
```

## Keeping machines in sync

Tracked files (contract, skills, CLI, docs) travel through git; private files never leave their machine.

Workers run release tags; the coordinator, where toli itself is developed, runs `develop`. A worker's checkout is a
release install: detached at a `vX.Y.Z` tag, moved only by `bin/toli upgrade` (which `bin/toli sync` runs there).
The coordinator's checkout is a development clone on `develop`, where `bin/toli commit toli` lands work and
`just release` cuts the tags ([releasing.md](releasing.md)). To put a worker on releases once (clean tree, no active
runs): `git -C <root> fetch --tags origin && git -C <root> checkout --detach vX.Y.Z && bin/toli self sync`.

    bin/toli sync          # development clone: git pull --ff-only; release install: bin/toli upgrade (latest tag)
    bin/toli sync --all    # this clone, then every other machine in config/fleet.json over ssh

Both refuse when tracked files have local changes. In chat: `/sync-toli` (this machine) or `/sync-toli --all`. So
after a release, `sync --all` on the coordinator pulls `develop` there and upgrades every worker to the new tag
(checkout, `migrate`, `harness sync`, runtime, and a reinstall of the lead service and tick wherever they are
installed); each worker's running jawans finish on the runtime they started with and are not stopped
([install.md](install.md#upgrading)). A new tag alone changes nothing: the update notice tells the owner, and workers
move on his word.
