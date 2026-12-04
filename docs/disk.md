# The disk keeper

Low free disk never stops work on a toli machine. No floor refuses a spawn, a pick, or a build; only a disk under the
emergency level with nothing left to free but build folders in use pauses new jobs ("When only folders in use are
left"), and a gate does not start under the floor (see "Before a gate" below). When free space on
the volume holding toli is under the floor, toli deletes rebuildable output until free space is back at the floor.
Nobody has to decide anything and nobody is asked. The floor is `capacity.diskKeepGB` in `config/machine.json`
(default 60), but never more than 15% of the volume's size: a setting too high for a small disk would otherwise keep
the keeper deleting forever, since free space could never reach it. On a 117 GB disk with `diskKeepGB` 100 the floor
is 17.5 GB, and `bin/toli disk keep` says so: `floor 17.5 GB (15% of 117.0 GB disk; capacity.diskKeepGB 100 is above
it)` (`--json`: `floorGB`, `floorNote`, `diskTotalGB`; the same text reaches `logs/disk.log` whenever the keeper
runs or skips).

**A full disk means delete the build folders nothing uses.** Every build folder no jawan, gate, subagent, process or
live build uses can go when the disk is nearly full: it rebuilds itself. If free space is still under the emergency
level after the idle steps (max(5 GB, 3% of the disk), never above the floor; `--json`: `emergencyGB`), the keeper
removes Docker volumes of idle build output (step 5), then Playwright's browser cache (step 6, the last resort),
re-checking free space after each item and stopping once it is over the emergency level. **A build folder in use is
never deleted whole, at any step:** one in a checkout a running jawan, a live native subagent, a running gate or any
process works in; nothing at all goes of one cargo's locks hold, one a live build compiles into (a cargo or rustc
working there or naming it, a held heavy-build slot, a running gate; see "Live builds" below), one holding open
files. Between its builds a held checkout's `target/` is only trimmed (step 1). The keeper says which it kept
(`skipped <path>: <why>`, `kept <path>: <why>`), and a run that ends still under the floor names each one it left
(`done, still under the floor: ...; left in use: <path> (<why>), ...`; `--json`: `inUseLeft`). A run that ends under
the emergency level with such folders left pauses new jobs instead (see "When only folders in use are left"): until
2026-11 the last resort deleted a busy checkout's build output too, and a worktree's `node_modules` went mid-gate
(T2030). A Sardar or jawan on any machine that finds its disk full runs `bin/toli disk keep` and never asks first,
and never deletes a `target/` with `rm -rf` itself: only the keeper sees a cargo in a build slot, a running gate and
cargo's own locks (T1901: a subagent's hand `rm -rf` of a target broke a `bin/toli build-slot -- cargo check`
compiling into it). When free space comes back over the floor while the keeper lists build folders, it deletes
nothing and says who freed it:
`done: free A -> B, freed by another process meanwhile, not the keeper`.

    bin/toli disk keep [--dry-run] [--floor <GB>] [--json] [--background]

## The floor at setup

A fresh install can start with less free disk than the default floor: a laptop with 6.4 GB free under a 117 GB disk's
17.5 GB floor would have its first tick delete every idle build folder there is, unasked. So `bin/toli init` on a
new machine (no `config/machine.json` yet, no `capacity.diskKeepGB` set) reads free disk, and when it is under the
default floor sets `capacity.diskKeepGB` to half of what is free (GB, one decimal, rounded down; at least 1) and says
so: `disk floor 3.2 GB (capacity.diskKeepGB): free disk 6.4 GB at setup is under the default floor 17.5 GB ...`. The keeper
then deletes only once free disk falls under that. The change goes to `logs/capacity.log` as made by `bin/toli init`
([fleet.md](fleet.md#who-changed-the-capacity)); raise it once space is freed with
`bin/toli capacity set diskKeepGB=<GB> --reason "<why>"`. Re-running `init` never resizes the floor.

## When it runs

- Before every jawan starts (`bin/toli spawn`, queued runs a finishing run starts, automatic continuations) and
  before every `bin/toli exec`. It runs inline, and the run starts anyway.
- Before a gate starts (see "Before a gate").
- Every minute from the tick (`bin/toli schedule install`), detached: the tick only reads free disk and, under the
  floor, starts a background `bin/toli disk keep --background` to do all of it (every step below, the last resort
  included), then goes on. `--background` skips the scan for builds outside the clones (below).
  The tick's own queue drain runs no keeper. A slow keeper (on an I/O-starved disk one run can take an hour) so never
  holds up a tick. Nothing starts while a keeper runs or a live pause holds it; in a dry run nothing starts. The tick
  records the keeper it started in `state/disk-keep.background.json` (pid, start time): while that pid is still that
  `toli disk keep`, no other starts, its lock released or not; once it has run 1 h the tick kills it
  (`disk keeper: killed background keeper pid <n>, running <m> min (limit 60 min)` in `logs/tick.log`) and starts
  another. A pid ps cannot show to be that keeper (reused after it ended) is never killed (T2170).
- By hand, with `bin/toli disk keep`. `--dry-run` (or `TOLI_DRY_RUN=1`) lists what would go and counts each folder's
  size as freed. It makes every check a real deletion makes (cargo's locks, taken and released at once, the processes,
  live builds and open files of a target wipe (step 1), open files under a `node_modules` or `dist`) and deletes
  nothing, so it keeps
  what a real run would keep, with the same reason; it never pauses jobs. `--floor` overrides the floor and is not
  capped (it is the
  caller's choice), so a dry run with a high floor shows the whole plan.

Only one keeper runs at a time (`state/disk-keep.lock` holds its pid). Every action goes to `logs/disk.log`. A reason
the keeper did not run (paused, or another keeper busy) is logged once when it starts, not on every minute's tick.
Every `bin/toli disk keep`, by hand or in the background, has a time limit of 2 h: a call that never returns (a
macOS privacy prompt nobody answers, a hung disk or tool) blocks the keeper's own thread, so a watchdog thread logs
`disk keeper: stopped after its time limit of 120 min` to `logs/disk.log` and stderr and kills the process; the next
run starts over (`src/fleet/disk-watchdog.ts`).

## Switching automatic deletion off

`"capacity": { "diskKeep": false }` in `config/machine.json` (default `true`) turns every automatic deletion off on
that machine: before a jawan start, in the tick, the background keeper and the fallback sweep. Toli then deletes
nothing on its own; `bin/toli disk keep` run by hand still works as below, and says `automatic deletion: off`. Low
disk only alerts: before a jawan start and in every tick toli reads free disk, and when it is under 10 GB (or the
emergency level, when that is higher) it posts one inbox item, at most once per machine every 6 hours
(`state/disk-alert.stamp`), titled `disk low on <machine>`, naming the biggest build folders (those of no-mistakes
run worktrees too, each with its run and status), every cargo-target Docker volume with its size and who uses it
(see "Cargo targets in Docker volumes") and, under `Caches (reported only, nothing deleted)`, what the keeper would
take from sccache, Go's build cache and Docker's build cache (`would run docker builder prune -af: build cache
35.92GB (22.4GB reclaimable)`; nothing is pruned) so that machine's own
lead decides what goes ([sardars.md](sardars.md#each-machines-disk-is-its-own-leads-job)); it is not forwarded to the
coordinator. The tick posts it from a detached `bin/toli disk alert`, so sizing the
folders never holds the tick up; `bin/toli disk alert` by hand posts it at once. Any value but `true` or `false` also
deletes nothing and says why.

## Pausing it for a long job

A long job that must keep its build output for a while (a release build, a test gate, a benchmark) writes its own
pid to `state/disk-keep.pause`, optionally followed by a short reason, and removes the file when done:

    pause=/path/to/toli/state/disk-keep.pause        # in your toli checkout
    printf '%s\nrelease gate\n' "$$" > "$pause"      # first word: a pid; the rest: a reason
    ...                                              # the long job
    rm -f "$pause"

While that pid is alive the keeper deletes nothing (`bin/toli disk keep` says `paused by pid N (reason)`). Once the
pid is dead the file is stale and ignored, so a job killed before its cleanup never blocks the keeper for good. A
pause also expires 2 hours after the file was last written (its modification time), even while the pid lives: a
job that hangs, or forgets its cleanup while its shell lives on, cannot turn cleaning off for good. The keeper then
removes the file and logs once `pause by pid N expired after 2 h; cleaning resumed`. A job that runs longer than 2
hours touches the file again before then (`touch "$pause"`, say once an hour) to keep its pause. Use this file,
never `state/disk-keep.lock`: the lock belongs to the keeper itself.

## What it deletes, in order

It stops as soon as free space is back at the floor: no margin on top, since every build folder it deletes beyond
that is one a build would have reused, and the keeper runs again before the next jawan starts and every minute
anyway. Within each step it takes the least recently used folders first (by the newest modification time of the
folder and its direct children: a build rewrites `target/debug`, `node_modules/.bin`), so the output of the work
going on now goes last. No step takes build output in use. Steps 5 and 6, and a held clone's `target/` (step 1), run
only under the emergency level and stop as soon as free space is over it. Each item freed is logged with its size and
its step (`deleted <path>, freed X GB (step 1: idle target)`, `removed docker volume <name> (23.1 GB), freed 22.0 GB
(step 5: idle build volume)`). The run's start (`free X GB < floor Y GB: freeing build output until free space is back
there`) and each step it starts while free space is still under the floor (under the emergency level for step 5), with
free space then (`starting step 2: node_modules and dist of idle checkouts (free X GB)`; step 0 only when there are
leftovers), go to `logs/disk.log` the moment they happen, so a run that takes an hour on a starved disk shows how far
it got (T1430).

0. Leftovers of an interrupted target wipe (see 1): every untracked `<name>.toli-wipe-<ms>` folder of a checkout, which
   nothing builds into any more, is deleted whole before anything else, root-owned files through a throwaway container
   as in step 1 (`deleted <path>, freed X GB (step 0: leftover of an interrupted target wipe)`, or `kept <path>: ...`
   with the reason).

1. Docker's build cache first, whole: `docker builder prune -af`, build cache only (never volumes, images or
   containers), when Docker is reachable and the cache holds anything (`docker system df`). Nothing on disk refers to
   it and the next build refills what it needs, so it goes before any checkout's build output; a run that swept
   targets back to the floor used to stop there and never reach Docker, while the cache grew to 35.9 GB (T1293). The
   line says what it reclaimed (`ran docker builder prune -af: reclaimed 35.92GB`), an empty cache says `docker build
cache: empty, nothing to prune`, and a dry run prunes nothing and reports the size instead, counting it as freed
   (`would run docker builder prune -af: build cache 35.92GB (22.4GB reclaimable)`). Never while a `docker pull`,
   `build`, `buildx`, `compose up` or `load` runs (as in step 3: `docker build cache: skipped (pid N `docker buildx
   build ...` is running; ...)`). No docker, or a daemon this account cannot reach, says nothing here (step 3 says
   it). Then build output finished no-mistakes runs left in their worktrees, then Docker volumes of build caches no
   container uses, then stale artifacts out of the `target/` folders of project checkouts that nothing uses, then those
   whole `target/` folders, only while free space is still under the floor. A checkout is all registered projects'
   clones plus their git worktrees. Nothing uses it when no
   running jawan works in it (or, for a main clone, on its project), no live native subagent's open task records it as
   its workspace (a jawan between two commands runs no process there; `skipped <dir>: T<n>'s jawan <id> works in
it`; a done or dropped task's old jawan tag holds nothing, since that subagent lives on in the lead session and
   moves to other tasks: a follow-up reopens the task first), no running gate checks it (`bin/toli gate run`, `push
--gate`, the pre-push hook; `skipped <dir>: a gate of <project> (pid N) runs in it`), and no process has its working
   directory inside it. A harness's idle helper is not such a process: omp's worker daemon (a command line whose
   program is named `omp` and whose first argument is exactly `__omp_worker_daemon`, such as
   `~/.bun/bin/omp __omp_worker_daemon`; a command that only names it, like `grep -r __omp_worker_daemon` or
   `cargo test __omp_worker_daemon`, still counts) keeps the folder it started in, often a clone, for its whole life
   and never builds there (T2547: it held a 122 GB target on a host 6.5 GB from full), so its working
   directory holds neither a checkout here nor a workspace in the wipe below; what it runs, maps or holds open still
   does. The same check holds `node_modules/` and `dist/` in step 2. The wipe still takes cargo's locks
   and checks that no process and no live build uses the target (below and
   "Live builds"), so a build or test started from elsewhere is never cut off: the target is kept
   (`kept <target>: cargo (pid N) builds into it (CARGO_TARGET_DIR <dir>)`) and the keeper moves on to the next
   folder.

    Stale artifacts go before any whole target (T2259: one builder's `target/debug/deps` regrew to 190 GB of hashed
    rlibs from past lane builds, and the whole target was the keeper's only answer). Oldest target first, the keeper
    sweeps every entry of `<profile>/{deps,build,.fingerprint,incremental}` that nothing used for
    `capacity.diskSweepStaleMinutes` (default 180), exactly as the fallback sweep does (see "On a full disk"),
    under cargo's locks and only when nothing uses the target, re-measuring free disk after each target and stopping
    once it is back at the floor
    (`swept N stale artifacts from <target> (unused for 180 min, by mtime: ...), freed X GB (N bytes) (step 1: stale artifacts of an idle target)`).
    Only a target holding something to sweep is checked for use, and a target in use stays silent here: its wipe says
    why. A whole target goes after the sweep only if free space is still under the floor. A target a live container
    mounts is never swept either.

    Build-cache volumes come before any checkout's `target/` (T2232: a release lane's 120 GB target was wiped twice
    while an unused 112 GB cargo-target volume sat beside it). A volume is one only by an exact name rule, failing
    closed: its name is one of the cache names in `capacity.diskCacheVolumes`, or ends in `_<name>`, that is, its last
    `_`-separated segment (two for a name like `cargo_target`) after the compose `<project>_` prefix is exactly that
    name, case-insensitive (default `target`, `node_modules`, `cargo_target`, `cargo_registry`, `cargo_git`). So
    `x_target` and `app_backend_cargo_target` are caches, while `cargo-api_grafana`, `cargo_wal`, `retarget_home` and
    `myproj_targets_config` are not. It must also not look like data (the data words of step 5), and no container
    may mount it, running or stopped. Then, just before it goes, the keeper looks inside it read-only, from a
    throwaway `busybox:latest` container (`--pull never`, no network, the volume mounted read-only), since `<x>_target`
    also names a sync, replica or export destination. It goes only when its root holds a build cache's marker: a
    cargo target's `CACHEDIR.TAG`, `.rustc_info.json` or `debug/.fingerprint` / `release/.fingerprint`;
    node_modules' `.package-lock.json`, `.modules.yaml` or `.yarn-state.yml`; a cargo registry's `index` and `cache`;
    cargo git's `db` and `checkouts`. No marker, or no local image or a failed look, keeps it
    (`kept docker volume <name>: no build-cache marker inside it`, `...: cannot look inside it (<why>)`). Largest
    first, until free space is back at the floor
    (`removed docker volume <name> (104.5 GB), freed 104.0 GB (step 1: unused build-cache volume)`). Only where
    Docker answers (`docker cache volumes: skipped (daemon not reachable)`), never while a pull or build runs; a
    volume a stopped container still mounts waits for step 5.

    The keeper pulls the throwaway image itself when it is missing (T1066: an emergency run kept two idle
    cargo-target volumes, 30 GB, whole because `busybox:latest` had never been pulled on that machine). Just before a
    run's first look inside a volume (step 1 or 5, only when Docker may be used: not while a pull or build runs), it
    checks for the image and, when it is not local, pulls it once, at most 2 minutes for a few MB
    (`docker pull --quiet busybox:latest`), logged as
    `pulled busybox:latest (not local; the keeper looks inside docker volumes with it)`; a dry run says
    `would pull ...`. A run with no volume to look at makes no Docker call for it. The containers that look inside or
    empty a volume still never pull (`--pull never`): the pull comes before a look, never during a removal or
    emptying. A pull that fails
    (`could not pull busybox:latest (<why>): docker volumes the keeper must look inside stay unchecked`) leaves those
    volumes whole, and a run that ends under the floor names each one it could not look inside, with its size,
    instead of saying nothing more is free:
    `done, still under the floor: ...; nothing more it could look at is rebuildable and free right now; left unchecked, kept whole: docker volume <name> (17.3 GB) (could not look inside it: <why>)`
    (`--json`: `uncheckedVolumes`, each `name`, `sizeGB`, `reason`). The `disk full` alert names them too (see "When
    only folders in use are left"), and so does a gate's low-disk refusal, in the same form
    (`...; left unchecked, kept whole: docker volume <name> (17.3 GB) (could not look inside it: <why>)`).

    A `target/` in a main clone a live native jawan's open task records as its workspace (a task pinned to the clone,
    such as a release train, between two commands), or in a checkout where a held heavy-build slot's holder works
    (whatever target that build compiles into), stays while free space is over the emergency level
    (`skipped <target>: <why>; kept until free disk is under the emergency level`), never deleted whole. Under
    it, after step 5, it is trimmed again as below
    (`step 1: trim of a held clone's target, under the emergency level`), and it goes whole like any target
    nothing uses now (`step 1: idle target, under the emergency level`) only while free space is still under the
    emergency level: a full disk still deletes `target/` folders.

    Still under the floor after step 2, the `target/` of every checkout something holds (the one above, and one a
    running jawan, a live subagent, a running gate or a process works in) is trimmed between its builds: every entry
    of each profile's `incremental` folder, whatever its age, goes, and of the rest only what atime shows nothing read
    for the stale age; never the whole target (`swept N stale or incremental artifacts from <target> (unused for 1440
 min, or incremental, by atime: ...), freed X GB (B bytes) (step 1: trim of a held checkout's target between its
 builds)`). T3133: a release rail's jawan held its checkout for hours while its target grew past 200 GB, and the
    keeper, skipping it, freed nothing as free disk ran to 0. The trim takes cargo's locks first and goes only when no
    live build (see "Live builds"), process or open file uses the target; otherwise the target stays whole and the
    keeper says why (`kept <target>: in use (a build holds <lock>) (step 1: trim of ...)`). Cargo recompiles what it
    finds missing; rustc's incremental caches only speed up the next build of the checkout's own crates.

    A held target's trim never judges use by mtime (T4023). A build that finds an artifact up to date reads it but
    never rewrites it, so the warm cache a gate or release check reuses run after run keeps the mtime of the build that
    made it, hours old. On a Linux relatime mount (the kernel default: atime refreshed at most once a day) the trim
    judged by mtime once took 304 GB of a release train's warm cache in the two minutes between two gate runs, with no
    cargo, rustc, slot or gate record alive, and the next run built cold for three extra hours. So where atime cannot
    tell use within the stale age (relatime) the trim takes only what nobody read for a day (`unused for 1440 min ...
 by atime: relatime mount, age of a day or more`); where it never can (noatime, macOS without strictatime) it takes
    only incremental output (`incremental only, atime cannot tell use (noatime mount)`). An idle target's own sweep
    (step 1 above) still judges by mtime where it must: nothing holds it, and it may go whole next anyway. The
    keeper's fallback sweep (when the keeper fails) trims a held clone's target the same way.

    A target a live build holds (see "Live builds": a cargo or rustc building into it, a held heavy-build slot or a
    running gate in its checkout), held checkout or not, is never trimmed like that, but still under the floor after
    step 2 it loses what that build cannot be using (T1041: a release gate built for days in one checkout while its
    target grew to 315 GB, half of it superseded artifacts, and the keeper, keeping the target whole, freed nothing).
    The keeper takes when the oldest live build using the target started (from its process: the cargo or rustc, the
    slot's holder or the gate's runner) and removes, without cargo's locks, whole cargo units in each profile's
    `deps`, `build`, `.fingerprint` and `incremental` folders that nothing read or wrote since before that start, and
    for at least `capacity.diskLiveSweepMinutes` (default 1440, a day). A unit is every entry carrying one cargo hash
    (`libserde-<hash>.rlib`, its `.rmeta`, test binary and dep-info, `build/serde-<hash>`,
    `.fingerprint/serde-<hash>`): it goes whole or not at all, and since a build reads every unit's fingerprint as it
    starts, a unit the build uses stays. Use is told by access time only: on a Linux relatime mount (access time
    refreshed at most once a day) only what nobody read for a day before the build started goes; where access time
    never tells use (noatime, macOS without strictatime), or the build's start cannot be told, nothing goes and the
    keeper says why (`kept <target>: in use (cargo (pid N) builds in <dir>; cannot tell when cargo (pid N) started)`).
    Nothing newer than the build's start goes, nor anything a process holds open, runs or maps. Each target's line says
    what it freed (`swept N stale artifacts from <target> under a live build (unused since <time>: before <build>
 started at <time> and for 1440 min, by atime: ...), freed X GB (B bytes) (step 1: stale artifacts of a target a
 live build holds)`).

    A build can start checking its units while the keeper sweeps, so the keeper decides each unit again as it goes.
    It first moves the unit's fingerprint aside to a `.toli-quarantine.` name, so no cargo can find the unit up to
    date any more (one that looks rebuilds it), then checks every entry of the unit once more: if any was read or
    written since, the fingerprint goes back and the unit stays whole. Otherwise its other entries move aside too, are
    checked a last time and go. Whatever a cargo writes under a unit's names meanwhile is never deleted. A keeper
    killed part way leaves `.toli-quarantine.` entries behind; the next sweep deletes them, which only makes cargo
    rebuild those units.

    The wipe takes cargo's own file locks (`.cargo-lock`, `.cargo-build-lock`, `.cargo-artifact-lock`; cargo holds
    them while it compiles) and then checks that no process and no live build (see "Live builds") uses the target.
    Cargo releases its locks before it runs
    the test binaries, so the locks alone are not enough. The target is in use when, from the process table (`ps`,
    then each process's executable, mapped files and working directory: `lsof -d cwd,txt` on macOS, `/proc/<pid>/exe`
    and `/proc/<pid>/cwd` on Linux), any process runs an executable or maps a file under it, works inside its
    workspace (the folder holding `target/`; omp's idle worker daemon, above, does not count), or is `cargo`, `rustc`,
    `rustdoc`, `clippy-driver`, `just` or one of the
    machine's own build tools (`capacity.diskBuildTools`, below) working in, above, or naming that workspace; when a
    cargo process (`cargo`, `cargo-clippy`, `cargo-nextest`, ...) runs in the folder holding the target (`cargo test`
    drops its locks before it runs the test binaries one after
    another); or when any process holds a file under it open. A build tool whose working directory cannot be read
    (Linux hides `/proc/<pid>/cwd` of a process whose group differs from the keeper's) is placed where it was started:
    its own or its nearest ancestor's `--cwd` argument (a relative one taken from where that ancestor's parent runs),
    or the readable working directory of its nearest such ancestor, else the folder a heavy-build slot held by it or
    an ancestor builds in; it uses the target when that folder is in, above or on the workspace, or its command line
    could run from the target (as for an uninspected process, below). Only one that cannot be placed anywhere but `/`
    or the home folder counts as using every target. A process table it cannot read counts as in use. A
    process of the user's that cannot be inspected (lsof leaves out one caught mid-exec; Linux hides the files of one
    that is not dumpable, such as `systemd --user`, or one in a container) counts as in use only when its command
    line could run from the target: the command line names the target or its workspace, or its program is a file in
    the target (a relative program counts when it names one from a parent folder of the target). For a process in a
    container (its `/proc/<pid>/cgroup` names a container id) the program is looked up through the folders its
    `/proc/<pid>/mountinfo` mounts from the host, so another project's target, which no mount shows, stays free. On
    Linux every one of these checks, and the working directories and open files of steps 1 and 2, reads `/proc`
    (`/proc/<pid>/cwd`, `exe`, `maps`, `fd/*`, `comm`), so they hold where `lsof` is not installed. Each skip is
    logged with its reason. Only then does it rename the folder aside under the locks (`<target>.toli-wipe-<ms>`; the
    checkout's `.git/info/exclude` gets `*.toli-wipe-*` first, so `git status` and any dirty-tree check never list it),
    release them, and delete the renamed tree (where the rename fails, as it can on a full disk, it deletes the folder
    in place under the locks). A cargo that starts meanwhile waits on the lock, then builds into an empty target.
    Files a container wrote as root (a `target/` or `node_modules/` a compose stack built into) go through the same
    throwaway container as a no-mistakes run's (step 1), never sudo; a tree that still stays is logged
    (`kept <target>: renamed aside to <path>, which stays: <why>`) and deleted first by the next keeper run (step 0
    above), as is one a killed keeper left behind.

    A target that is in use right now (jawans building it back to back hold its lock all the time) is kept whole:
    beyond the units a live build cannot be using (above), the keeper never deletes part of a target under a live
    build. Cargo links up-to-date artifacts it compiled hours ago, so artifacts left unwritten for hours are not stale
    to a running build, and deleting them breaks it at link time
    (`crate ... required in rlib format, but was not found`). A target a live build uses never goes, nor one a lock
    or an open file holds. The keeper tries the wipe once; it checks `state/disk-keep.pause` before the wipe, so a job
    that writes the pause is not cut off.

    no-mistakes runs each gate push in a detached worktree, `$NM_HOME/worktrees/<repo>/<run>` (`NM_HOME` defaults to
    `~/.no-mistakes`), and removes it when the run ends, best effort: a run whose checks started a compose stack leaves
    that stack's root-owned `docker-data/backend/target` behind, about 20 GB a run. The keeper looks only under
    `$NM_HOME/worktrees/`: a run in a worktree root elsewhere is never freed. It reads no-mistakes' own state,
    `$NM_HOME/state.sqlite`, read only, again just before each deletion:
    a worktree is finished only when run records name it and every one is terminal (`completed`, `failed`,
    `cancelled`, `checks_passed`, `handed_off`, `ci_monitor_interrupted`). Anything uncertain counts as in use and
    keeps its build output at every step, the last resort included: a pending or running run, a status it does not
    know, a worktree no record names, a database it cannot read (`skipped <path>: no-mistakes run <id> is running`).
    In a finished run's worktree it takes the build folders a checkout has (see "What it never deletes") plus, inside its other ignored folders
    (up to 4 levels down, symlinks never followed), a `target` cargo marked as its own (`CACHEDIR.TAG` or
    `.rustc_info.json`) and `node_modules`; never a nested `dist` or unmarked `target`, nor the database or upload
    folders beside them. Each one still passes every check a target wipe makes (cargo's locks, processes, open files,
    live container mounts). Files a container wrote as root go through a throwaway container that binds the folder's
    parent and removes it (`docker run --rm --network none --user 0:0 ... busybox:latest rm -rf`), never sudo; with no
    docker to reach the folder stays (`kept <path>: it holds root-owned files, and docker is not reachable to remove
them (never sudo)`).

2. `node_modules/` and `dist/` of those idle checkouts, unless a process holds a file in them open. A project main
   clone's `node_modules/` is never deleted: builds run there between jobs (a project's build queue) and do not
   reinstall dependencies on their own, while cargo rebuilds a wiped `target/` by itself.

    A `target/`, `node_modules/` or `dist/` folder steps 1 and 2 deleted within the last 6 h that has grown back
    since, to under 2 GB, is left alone while free disk is over the emergency level (`skipped <path>: the keeper deleted
 it N min ago and it grew back to 0.6 GB, under 2.0 GB; left alone for 6 h (until <time> UTC) ...`). A build that refills a
    small folder at once means deleting it frees next to nothing, so with free disk just under the floor the keeper
    would otherwise delete the same folder every minute and cost that build its cache each time (T2122: a main clone's
    0.6 GB `target/` went 71 times in one day, free disk 33.7 GB against a floor of 34). A regrown folder of 2 GB or
    more (`du -sk`, read only for a folder deleted within the 6 h) goes again like any idle one: deleting it frees a
    real share of the gap to the floor, and the rule had left idle cargo targets of 6.6 GB to 21 GB alone for hours
    on machines under the floor (T1429: a 49.5 GB target refilled to 64 GB within 4 h while free disk stayed under the
    floor, then fell to 0.1 GB before the emergency level freed it). So does one whose size `du` cannot read in full
    (an unreadable subfolder, a timeout on a starved disk): a partial total is no proof it is small. 2 GB is over 3x
    the T2122 folder and under a third of the smallest of those. A run
    that ends under the floor names each folder it left alone this way, with its size and when the 6 h end
    (`done, still under the floor: ...; left alone as regrown: <path> (0.6 GB, until <time> UTC), ...`). Each real
    deletion of those steps is recorded with its time in `state/disk-keep.deleted.json`
    (entries drop after 6 h; a file that cannot be read or written holds nothing back). Such a folder is never one in
    use: when free disk falls under the emergency level, in that run (before step 5) or a later one, it goes like any
    idle folder (`(step 1: idle target, under the emergency level)`), and it never counts toward pausing new jobs. A
    folder in use is never deleted, whatever its size.

3. Docker: `docker image prune -f` (dangling images only); under the emergency level (see 6) `docker image prune -af`,
   every image no container uses. Docker's build cache already went in step 1. This step never touches volumes or
   containers (step 5 removes idle build-output volumes). A prune
   deletes what a pull or build in flight has fetched but not yet tagged or started (a `lease does not exist` or
   `lchown ... no such file` failure of `docker pull`), and an unused image a minute-old pull just left is gone before
   its container starts, so Docker is pruned only when it is due (`state/disk-docker-prune.json` holds when, free
   disk then, and what the last prune reclaimed):
    - not while a `docker pull`, `build`, `buildx`, `compose up` or `load` process runs on the machine (found in `ps`;
      a pull or build started through the Docker API by another tool is not seen, and `docker run`'s implicit pull is
      not either): `docker: skipped (pid N `docker pull ...` is running; ...)`. A `compose up` kept in the foreground
      keeps Docker unpruned while it runs;
    - at most once every 30 minutes;
    - after a prune that reclaimed 0 B, not again until free disk has dropped 1 GB below its level then, or 6 hours
      have passed.

    A dry run reads that state and applies the same rules but never writes it.

4. Compiler caches, each reported on its own line:
    - sccache: when its local cache is over `capacity.sccacheCapGB` (default 10) or its own cap, whichever is lower,
      the oldest entries until it is back under, e.g.
      `trimmed sccache <dir>: N oldest entries, 14.2 GiB -> 10.0 GiB (cap 10.0 GiB: capacity.sccacheCapGB; its own 20.0 GiB)`.
      A missing entry is only a cache miss. A cache at its own cap is also handled on every tick, whatever the free
      disk (see "sccache at its cap" below);
    - Go's build cache (`go env GOCACHE`), whole, with `go clean -cache`, e.g.
      `cleaned go build cache <dir> (go clean -cache): 28.7 GiB`; go rebuilds what it needs. Never while a go build
      of this account is live: a running `go` command or a toolchain tool from `$GOROOT/pkg/tool/` (compile, link,
      asm, ...), read from `/proc/<pid>/comm` and `exe` on Linux and `ps` on macOS
      (`go build cache: skipped (go (pid N) is running)`); a long-lived `go run` keeps it too. Nor while a
      heavy-build slot is held or a gate runs, the same signals that keep a target (see "Live builds" below): their
      next go command may start any moment (`go build cache: skipped (heavy-build slot N (pid N) is live)`,
      `go build cache: skipped (gate of <project> (pid N) is live)`). Nor while a jawan works in a Go project (T1424),
      found as step 1 finds what holds a checkout: a running jawan whose folder or project's main clone is one, or a
      live native jawan's task worktree that is one
      (`go build cache: skipped (<dir>, a Go project: jawan <id> works in it)`): it runs its go steps one after
      another, so between two of them no go process is live, and a cache cleaned then fails the next step. A folder
      is a Go project when it or a folder above it holds `go.mod` or `go.work`, or a folder up to 3 levels below it
      (never a hidden one, `node_modules`, `target`, `dist` or `vendor`) holds `go.mod`. Never while the cache holds
      under 8 MiB, as a cache already cleaned does: cleaning it again frees nothing, so it is not rerun on every tick
      under the floor (`go build cache: skipped (<dir> holds 1.0 MiB, under 8.0 MiB)`) until it grows past that. A
      machine without go says nothing.

    With `capacity.diskKeep` false neither is touched on its own: the low-disk alert reports both, as a dry run of
    this step (`would trim sccache ...`, `would clean go build cache ...`).

5. Only under the emergency level (see 6): Docker volumes of idle build output, largest first (sizes from `docker
system df -v`), until free space is over that level. A volume is build output only when its name says so (ends in
   `target`, as `demo_backend_target` or `app-target` do, or contains `cargo` or `node_modules`) or a container mounts
   it at a `target` or `node_modules` folder or a `cargo` path (`/app/target`, `/usr/local/cargo/registry`). Never
   one whose name or any mount point may hold data, whatever else matches: a name or mount point containing `pg`,
   `postgres`, `sql`, `maria`, `mongo`, `redis`, `valkey`, `data`, `db`, `upload`, `media`, `minio`, `elastic`,
   `opensearch`, `clickhouse`, `kafka`, `rabbit`, `backup`, `storage`, `vault` or `secret` (`kept docker volume
<name>: ... may hold data`). Never one a running, paused, restarting or just-created container uses (`kept docker
volume <name>: container <c> uses it (running)`). A stopped (`exited` or `dead`) container that still mounts it is
   removed first (`docker rm`, never `-v`, so its other volumes stay; `compose up` creates it again), since Docker
   refuses to remove a volume a container references, but only when that container holds nothing but build output:
   every one of its mounts is a named build-output volume as above (no bind mount, tmpfs, anonymous volume or
   data-looking volume), and its image is no database or data store (`postgres`, `mysql`, `mariadb`, `mongo`,
   `clickhouse`, `redis`, `elasticsearch`, `opensearch`, `minio`, `rabbitmq`, `kafka`, `zookeeper`, `cassandra`,
   `etcd`, `vault`, a registry and the like). Otherwise the volume is skipped whole (`kept docker volume <name>:
stopped container <c> mounts it and its image postgres:16 keeps data`, `... it also has a bind mount <path> at
<dest>`) and the keeper moves on. Like steps 1 and 3 it never runs while a `docker pull`, `build`,
   `buildx`, `compose up` or `load` runs (`docker volumes: skipped (pid N ... is running)`). Docker's build cache
   already went in step 1. On macOS Docker Desktop keeps volumes in its VM disk image, so the host may get the space
   back only later; the keeper logs what free space actually gained. Then, still under the emergency level, a
   cargo-target volume that only stopped containers mount and that could not go whole is emptied in place (see
   "Cargo targets in Docker volumes").
6. The last resort, only when free space is still under the emergency level after steps 1 to 5: max(5 GB, 3% of the
   disk), never above the floor (6.8 GB on a 228 GB disk, 14 GB on a 468 GB one). Under the floor but over that
   level the keeper stops after step 4 (`done, still under the floor`). Under it, Playwright's downloaded browsers go
   (the `chromium-1140`-style folders in `PLAYWRIGHT_BROWSERS_PATH`, else `~/Library/Caches/ms-playwright` on macOS
   and `~/.cache/ms-playwright` on Linux; `playwright install` fetches them again), unless a process holds a file in
   them open (`free X GB is under the emergency level Y GB: deleting Playwright's browsers; build folders in use
stay`, `deleted <path>, freed X GB (step 6: last resort)`); `--json` sets `lastResort`. Docker's build cache
   already went in step 1, its idle build volumes in step 5. Build output in use stays even here, as does a folder a
   live container mounts (see "What it never deletes"). A run that still ends under the floor names every folder it
   left in use and every cargo-target Docker volume a running container uses (`left in use: <path> (<why>), ...,
docker volume <name> (<size>) (container <c> (running) uses it)`, `--json`: `inUseLeft` for the folders).

### Cargo targets in Docker volumes

A compose stack often builds its cargo `target/` into a Docker named volume (`<project>_backend_cargo_target`) rather
than a host folder, where the folder scan never sees it. A volume counts as a cargo target when its name contains
`cargo_target` or ends in `_target`, never when its name may hold data (the data words of step 5) and never an
anonymous one. Every keeper run under the floor lists each with its size (from `docker system df -v`, asked once per
run) and who mounts it, largest first:

- `docker volume <name> (130.4 GB): in use: container <c> (running) uses it`: a running, paused, restarting or
  just-created container mounts it. It is never emptied or removed, at any step. A run that ends under the floor
  names it beside the folders in use, and the `disk full on <machine>` alert lists it under `Docker volumes of cargo
build output that running containers use`;
- `docker volume <name> (4.7 GB): idle: only stopped container <c> (exited) mounts it`, or `idle: no container
mounts it`.

`--json` gives them as `dockerVolumes` (`name`, `sizeGB`, and `inUse`: who uses it, `null` when idle). An idle one
frees space at the existing steps: one no container mounts goes whole in step 1 (its name matches
`capacity.diskCacheVolumes`, as the default `target` and `cargo_target` do) or 5; one a stopped container holding
only build output mounts goes whole with that container in step 5. One whose stopped container holds more (a bind
mount of the sources beside the target volume, as a dev stack's backend usually does), which step 5 keeps, is then
emptied in place, still under the emergency level only: a throwaway `busybox:latest` container (`--pull never`, no
network; the run pulls the image before its first look if it is missing, see step 1) deletes everything in the
volume, and the volume and its containers stay, so the stack starts as before and its next build fills the target
again (`emptied
docker volume <name> (4.7 GB), freed X GB (step 5: idle cargo-target volume, emptied in place; container <c>
(exited) keeps it)`). Just before, the keeper reads the containers again and looks inside the volume, read-only: a
container that started meanwhile, a stopped database's container (its image as in step 5) or a volume without
cargo's markers (`CACHEDIR.TAG`, `.rustc_info.json`, `debug/.fingerprint` or `release/.fingerprint`) keeps it whole
(`kept docker volume <name> whole: <why>`). Like the rest of step 5 it never runs while a `docker pull`, `build` or
`compose up` runs, and a dry run says `would empty docker volume ...`. No `docker`, or a daemon this account cannot
reach: nothing is listed and nothing said.

### When only folders in use are left

A run that ends under the emergency level with build folders in use left pauses new jobs: it writes
`state/disk-hold.json` (why, since when, and until when: 30 minutes on, renewed by every keeper run that ends the same
way) and, when the pause starts, posts one inbox item, `disk full on <machine>: new jobs paused, only build folders in
use left`, naming each folder and what uses it (`new jobs paused until free disk is over the emergency level (...);
alert posted to the inbox` in `logs/disk.log`; `--json`: `jobsPaused`). When the run also left Docker volumes it could
not look inside (no local image to look with, say), the title ends `build folders in use and N unchecked docker
volume(s) left`, the body no longer says every idle build output went, and it lists each such volume with its size and
why under `Docker volumes left unchecked`. While it holds:

- a new jawan run is queued, not started (`queued <run>: new jobs paused (since <time>): <why>; it starts once the
disk keeper lifts the pause`); `bin/toli spawn --now` still starts one;
- queued jawan runs stay queued (the tick and a finishing run's supervisor start none);
- the tick starts no scheduled job (`due jobs not started: <names>: new jobs paused ...` in `logs/tick.log`); each
  stays due and runs once the pause lifts. `bin/toli job run <name>` by hand still runs.

Running work goes on: as it ends, its folders are no longer in use and the next keeper run (every minute from the
tick while free disk is under the floor) frees them. A keeper run that ends over the emergency level, or a tick that
finds free disk back over the floor, lifts the pause (`new jobs resume: free X GB is ...`); a pause no keeper renews
lapses after its 30 minutes.

### Live builds

A live build is a running `cargo` (`cargo`, `cargo-clippy`, `cargo-nextest`, ...) or `rustc`, a held heavy-build
slot ([fleet.md](fleet.md), "Heavy-build slots"), or a running gate (`bin/toli gate run`, `push --gate`, the pre-push
hook: a `running` record in `state/gates/<project>/` whose runner is alive, building in the checkout it names). It
compiles into the `CARGO_TARGET_DIR` in its environment when one is set (relative to its working directory, as cargo
reads it), else into the target of the workspace it works in, or above it within the same git checkout (a `just`
recipe or a gate runs cargo from a checkout's top); a build above the checkout holding the workspace, such as a slot
held from toli's own checkout above every task worktree under `projects/`, builds none of that checkout's targets.
An argument naming a path in a target (`--target-dir`, rustc's `--out-dir`) or a workspace's
`Cargo.toml` (`--manifest-path` from elsewhere) uses that target too. The keeper reads cargo and rustc processes from
`/proc/<pid>/comm`, `cwd`, `environ` and `cmdline` on Linux, and from `ps -E` and `lsof -d cwd` on macOS; a slot's
holder writes its working directory and `CARGO_TARGET_DIR` into the slot's lock file (`state/build-slots/<n>.lock`)
when it takes the slot, and the keeper reads that only while the slot is held. A build in a slot or a gate is
therefore seen even between two cargo runs, and a build whose target lies outside the checkout it works in (a shared
`CARGO_TARGET_DIR`) is seen too. Such a target is never deleted, at any step; under the floor it only loses the
artifacts its live builds cannot be using (step 1). A build's start is its process's: `/proc/<pid>/stat` on Linux,
`ps -o lstart` on macOS.

### sccache at its cap

An sccache server whose local cache sits at its cap evicts an entry for every one it stores, and a long-lived one can
wedge there: its clients sleep on its socket, it starts no compiler, and builds freeze for an hour while it still
answers `sccache --show-stats` (mozilla/sccache#629). `sccache --stop-server` frees them at once: the next compile
starts a fresh server and a cargo already running goes on with it. So the minute tick, whatever the free disk, checks
this user's running sccache server (src/fleet/sccache-keep.ts): when `--show-stats` reports its local cache at 95% of
its cap or more, it deletes the oldest entries until the cache is at 80% of its cap, then, once the server runs no
compiler (no child process), stops it with `sccache --stop-server`; a fresh server sizes its cache from the folder and
starts with that headroom. A server running a compiler is never stopped; the tick asks again a minute later. It sends
no signal, never touches another user's server, and asks nothing when no server of this user's runs, so it never
starts one. A build's own server in its scope (`toli-sccache-<slot>-<pid>.sock`, see
[fleet.md](fleet.md#heavy-build-slots)) is left alone: it sizes its cache from the folder when its build starts and
stops when the build ends. `logs/tick.log` gets a line when it trims or stops (`sccache: 20.0 GiB at its 20.0 GiB
cap: trimmed ...; stopped the sccache server (pid N), the next compile starts a fresh one`); a dry run
(`TOLI_DRY_RUN=1`) only says what it would do. A server run by a service manager (a systemd user unit) exits on
`--stop-server` like any other; the next compile starts one when the unit does not restart it.

## On a full disk

`bin/toli disk keep` works at 0 bytes free. A write that fails never stops it: it writes its start and each step's
start at once, and any other line waits in memory until the first deletion (then goes to `logs/disk.log`); a line it
could not write waits, in order and with the time it happened, for the next write that succeeds. `bin/toli disk` runs
Bun with its transpiler cache off (`BUN_RUNTIME_TRANSPILER_CACHE_PATH=0`), and a keeper lock it cannot write is done
without (the log says `freeing without the keeper lock`). It runs no shell and expands no glob, so it behaves the same
under any login shell (a zsh loop over `*/target` aborts with `no matches found` when one pattern matches nothing).
If the keeper fails anyway (free disk unreadable, a broken `config/machine.json`), a fallback
sweeps the stale artifacts out of every target nothing uses, with no keeper lock and no free-disk reading: every entry
directly inside `<profile>/deps`, `build`, `.fingerprint` and `incremental` (any profile dir up to three levels down:
`target/debug`, `target/<triple>/release`, ...) that went unused for `capacity.diskSweepStaleMinutes` (default 180).
It takes cargo's locks first, as the wipe does, and holds them while it deletes, so a target in use stays whole
(`kept <target>: in use (...)`). Unused means no file in the entry was read or written since, judged by access time
where the mount keeps it current enough and by modification time elsewhere: `noatime` mounts, Linux `relatime` (the
default; it refreshes access times at most once a day, so access time counts only for an age of a day or more), and
macOS volumes not mounted `strictatime`. The fallback reads the mount's options from `/proc/self/mounts` or `mount`
and names its choice in the log line (`swept N stale artifacts from <target> (unused for M min, by mtime: relatime
mount ...), freed X GB (B bytes)`). It never deletes a cargo lock file, anything holding one, anything newer than the
age, or anything a process holds open, runs or maps (lsof; `/proc` on Linux). Then the command exits 1 with the reason
instead of a crash. The keeper run before every jawan start and from the tick falls back the same way.

If `bin/toli` itself cannot run, delete the git-ignored `target/` folders by hand with `find` from the toli checkout
(no glob, nothing written; a tracked folder named `target` is not ignored, so it stays), then run `bin/toli disk keep`:

    find "$PWD/projects" -type d -name target -prune -exec sh -c \
        'git -C "$1/.." check-ignore -q "$1" && rm -rf "$1"' _ {} \;

## What it never deletes

A candidate is only a folder named `target`, `node_modules` or `dist` that git lists as ignored and wholly untracked
(`git ls-files --others --ignored --exclude-standard --directory`), or, in a finished no-mistakes run's worktree, a
cargo-marked `target` or a `node_modules` inside such an ignored folder (step 1). So it never touches sources, git
data, tracked `dist/` folders, or uncommitted work. Beyond those folders it deletes only Playwright's browser builds
and sccache entries. Of Docker's volumes it removes only the unused build caches of step 1 and the idle build-output
ones of step 5 (the name and mount patterns there), with the stopped containers that mount them; never a volume that
may hold data or one a running container uses, and nothing outside this account's registered checkouts, no-mistakes
run worktrees and its own caches.

It never deletes a build folder a live (running, paused, restarting or just-created) Docker container mounts, at any
step, the last resort included: a folder that is a bind mount's host folder, holds a volume's mountpoint, or is where
one of the container's mounts sits inside one of its bind mounts. A compose stack that binds `./apps/backend` at
`/app` and mounts the volume `backend_target` at `/app/target` hangs that volume on the host's `apps/backend/target`;
deleting that folder unhooks the volume inside the running container, whose `/app/target` then falls through to
whatever the bind shows, and the live backend breaks (T1256). The log says `kept <path>: container <c> (running)
mounts volume <v> at /app/target, over <path>; a folder a live container mounts is never deleted`. Docker is asked
once per run, at the first folder about to go. No docker, or a daemon this account cannot reach, means no container
holds anything; a daemon that answers but whose containers cannot be listed keeps every build folder that run. A
bind of the whole checkout alone does not hold its build folders.

## Builds outside the clones

AGENTS.md rule 5 (one code folder, one build folder) is enforced in code (`src/fleet/build-place.ts`), not only in
briefs. The known places are a registered project's clone (`data/projects.json`), a task worktree toli made for a
`worktree-per-task` project (`projects/.worktrees/<project>/<T-id>`), a no-mistakes run worktree
(`<NM_HOME>/worktrees/<repo>/<run>`, the gate's own), toli's own checkout, and the temporary clone
`just release --dry-run` makes for its verify run: `scripts/publish.ts` writes `.git/toli-release-dry-run` in it,
naming the clone's own path, and the guard takes a clone only when that marker names it and its origin is toli's
checkout (an unmarked clone, or a copy of a marked one, is still refused).

- `bin/toli build-slot -- <command>`, and so the cargo shim, which sends every heavy cargo command there (inside a
  slot too), refuses a build whose working tree is none of those places, before it queues for a slot. The working
  tree is the git toplevel of the cwd, or of the folder of cargo's `--manifest-path` (words after `--` belong to the
  program and are not read), climbing out of submodules; outside git it is the folder itself, which must lie in one of
  the places. A git worktree a jawan added, a `git archive` export or a `/tmp` copy is refused with
  `refusing to build in <tree>`. Light cargo commands (`metadata`, `fmt`, ...) build nothing and run anywhere.
- `TOLI_BUILD_PLACE_OVERRIDE="<why>"` lets one build through anyway, for an exception the user agreed to: it
  prints `building outside the clones` and appends `{at, tree, cwd, command, reason, pid}` to
  `logs/build-place.log`. An empty or blank value overrides nothing.
- `bin/toli disk keep` by hand or from a script (`flagged, not deleted:` lines; `outsideBuilds`,
  `outsideScanComplete` and `outsideScanUnanswered` in `--json`; never the tick's background keeper, whose lines
  nobody reads) and
  `bin/toli doctor` (`build-place`, a warning per folder, the first 10) flag, never delete, folders outside those
  places under `/tmp`, `$TMPDIR` and the home folder that hold a `target/` or `node_modules/`, and every
  `git worktree list` entry of toli's checkout or a registered clone that toli did not make. The scan reads up to 3
  levels below each of those folders (10,000 folders and 60 s each at most), skipping hidden folders, `Library` and
  `TemporaryItems` folders and the home folder's privacy-protected ones (`~/Desktop`, `~/Documents`,
  `~/Downloads`, `~/Movies`, `~/Music`, `~/Pictures`): on macOS opening one (or an app's
  `$TMPDIR/<app>/TemporaryItems`) raises a privacy prompt, and the read waits for an answer that on an unattended
  machine never comes. Each of the three folders is read by a process of its own (`src/fleet/stray-walk.ts`), stopped
  5 s past its 60 s, so a folder that blocks anyway costs that much at most: the folders found are still listed, the
  scan reads as incomplete, and the folder it gave up on is named (`the scan gave up on <folder>`).

A cargo that bypassed the shim (another cargo ahead of it on PATH) reaches toli only through the rustc wrapper
([fleet.md](fleet.md#heavy-build-slots)), which takes a slot but does not check the place. toli has no node or pnpm
wrapper, so `npm`, `pnpm` and `bun` builds are not checked when they start; their `node_modules/` outside the places
still shows up in `disk keep` and `doctor`.

## Settings

```json
{
    "capacity": {
        "diskKeep": true,
        "diskKeepGB": 60,
        "sccacheCapGB": 10,
        "diskSweepStaleMinutes": 180,
        "diskLiveSweepMinutes": 1440,
        "diskBuildTools": ["my-queue"],
        "diskCacheVolumes": ["target", "node_modules", "cargo_target", "cargo_registry", "cargo_git"]
    }
}
```

`diskKeep` false leaves all deleting to the lead (see above). `diskKeepGB` is the floor in GB, capped at 15% of the
size of the volume holding toli (see the top of this page).
`sccacheCapGB` (default 10, a positive number of GB) is what step 4 trims sccache's local cache to while free disk is
under the floor, when sccache's own cap is higher; an invalid value is said in the keeper's lines and sccache keeps
to its own cap.
`diskSweepStaleMinutes` is how long an artifact in an idle target must go unused before step 1's sweep or the fallback
sweep (see "On a full disk") deletes it (a positive number of minutes; at 1440 or more, Linux `relatime` access times
count too).
`diskLiveSweepMinutes` (default 1440, a positive number of minutes) is the least time an artifact in a target a live
build holds must go unused, besides being unused since before that build started, before step 1 sweeps it (see
"What it deletes, in order").
`diskBuildTools` (default none) names this machine's own build tools, such as a project's build queue that runs
cargo from above its workspaces: while one runs, a target in a workspace it works in, above or names counts as in
use. An entry is a program name, matched against every word of a command line by file name (`my-queue` also
matches a script `/opt/tools/my-queue.ts`), or several words that must follow each other (`my-tool queue`).
`diskCacheVolumes` (default `["target", "node_modules", "cargo_target", "cargo_registry", "cargo_git"]`) lists the
cache names of step 1: a Docker volume whose name is one or ends in `_<name>` is a build cache, and one no container
mounts goes before any checkout's `target/`. A name that looks like data never counts. Each entry is name segments
joined by `_` (`cargo_target`); anything else (not a non-empty list, an empty or spaced entry) skips step 1, says so
in `logs/disk.log` and posts one inbox item until it is fixed.

Each machine reads its own `config/machine.json`. Machine-private cleanup scripts ([helpers.md](helpers.md)) can
still run on top of the keeper, but none of them may refuse work on low disk.

## Before a gate

A gate (`bin/toli gate run`, `push --gate`, the pre-push hook) builds for many minutes into a target the keeper must
leave whole while it runs, so one started a few GB over empty can fill the disk to 0 (T3133: a release gate did, and
the release tag came 43 minutes late). Before it starts a gate, not when that gate already passed on the tree or runs
already (those are skipped or joined as before), toli reads free disk. Under the floor it runs the keeper inline
(`disk: free X GB is under the floor Y GB: running the disk keeper before the gate`) and starts the gate once free
disk is back at the floor (`disk: free X GB -> Z GB, back at the floor; starting the gate`). Still under it, the gate
does not start and the command fails, naming the free disk, the floor, what the keeper did and the build folders it
left in use (`refusing to run the gate <recipe> in <dir>: free disk X GB is under the floor Y GB
(capacity.diskKeepGB), and a gate's build could fill it; the disk keeper freed ...; build folders in use left: ...`).
With `capacity.diskKeep` false the keeper does not run and a gate under the floor is refused the same way. Free disk
it cannot read starts the gate. A dry run (`TOLI_DRY_RUN=1`) runs no keeper and refuses nothing: it says what a real
run would do (`disk: dry run, starting the gate anyway: free X GB is under the floor Y GB, so a real run would ...`).
