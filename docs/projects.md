# Projects

A project is a git repository the lead (Sardar) can dispatch jawans into. Each machine clones the projects it works on
into `projects/<name>/` and records them in `data/projects.json`; everything toli keeps about a project lives in one
directory, `data/projects/<name>/`.

Every project keeps its vision in a repo-root `VISION.md` (any case); until it exists, a private draft lives under
`data/projects/<name>/`. Every brief cites it, and jawans decide within it.

Clones live inside the toli root, so TypeScript's default type roots, which read every ancestor's
`node_modules/@types`, also read toli's (e.g. node, d3, ws). toli keeps its Bun types out of there (`bun-types`, not
`@types/bun`); a project that wants none of toli's types can set its own `types` in its tsconfig.

## Registering a project

In the lead session:

    /add-project <name> <git-url | path> [machine]

Before anything is cloned, the lead asks one batched, multiple-choice question (full text in the `toli-projects`
skill): checkout (`clone` fresh, or `link <path>` to an existing checkout), workspace strategy (`same-branch
[<branch>]`, recommended, `branch`, or `worktree`; default from `defaults.workspace` in `config/machine.json`), PR or
MR (per-task strategies), the no-mistakes gate, the test/smoke command, and an optional standing push/PR grant. Reply
like `clone, same-branch, no, detect` or `link ~/code/shop, branch, mr, yes, bun test`.

With the answer, a jawan clones the repo (`bin/toli project add`) or links it (`bin/toli project link`), records the
choices (`bin/toli project set`), checks the forge and its auth (`bin/toli forge <name>`), and seeds
`data/projects/<name>/notes.md` from the repo's README, agent docs, and build files. Anything it cannot detect (an
unknown forge, no test command) comes back to the user as one follow-up question.

What each delivery choice means: [delivery.md](delivery.md).

Without a lead session, the same steps by hand:

    bin/toli project add <name> <git-url>        or   bin/toli project link <name> <path>
    bin/toli project set <name> --workspace same-branch --mode commit --branch main
    bin/toli project setup <name>

`bin/toli project link <name> <path>` registers a checkout the user already has: it checks it is a git repo,
reports its origin, forge and branch, and makes `projects/<name>` a symlink to it; `project drop --delete-clone`
removes only that symlink, never the checkout, and `project setup`/digest flag a link whose checkout moved.
`bin/toli project ensure <name> <git-url>` is the idempotent form used when work is sent to another machine;
`bin/toli project import` registers clones copied into `projects/` by hand.

`toli` itself needs no registering: it is a built-in project on every machine, its checkout the toli root, so
`bin/toli task add toli "<title>"` works anywhere and its jawans work in place there
([reporting-bugs.md](reporting-bugs.md#tolis-own-work-has-a-project-everywhere)). A project registered as `toli`
takes the name's place; one registered under another name keeps its own.

## Workspace strategy

Each project records where its jawans work (`workspace` in `bin/toli project list`; asked at registration and by
`/setup-project`; new projects start on the machine default, `defaults.workspace` in `config/machine.json`, which is
`same-branch` when unset):

| Strategy            | Where jawans work                                                         | Landing                    |
| ------------------- | ------------------------------------------------------------------------- | -------------------------- |
| `same-branch`       | the one clone, on the project's (fixed or checked-out) branch             | per the delivery mode      |
| `branch-per-task`   | the one clone, switched to the task branch before the jawan starts        | task branch pushed + PR/MR |
| `worktree-per-task` | `projects/.worktrees/<project>/<T-id>`, a worktree on its own task branch | task branch pushed + PR/MR |

A task branch is `toli/<machine>/<T-id>-<slug>` by default: task ids are numbered per machine, so two machines
working one project each have a `T12`, and the machine part keeps their branches apart on the shared origin.
`bin/toli project set <name> --task-branch "<pattern>"` names them another way, from `<project>`, `<machine>`, `<id>`
(required) and `<slug>` around literal text (for example `shop/<machine>/<id>-<slug>`); `--task-branch none` goes
back to the default. A task keeps the branch it was prepared on, recorded on the task, and has only that one: work for
a second branch (another ticket) is a task of its own, and `bin/toli commit --branch <b>` from a task's workspace
naming another branch than the task's is refused saying so (one task per branch). A name the pattern cannot make
(an issue-tracker key instead of the T-id, say) is a rename in the task's workspace, `git branch -m <new name>`, or a
re-cut there, `git switch -c <new name>` (from the task's tip, or from the base with its commits cherry-picked) and
then `git branch -d <old name>`. toli follows the branch the workspace is on and records the new name, saying so on
stderr and keeping a note on the task (`branch "<old>" -> "<new>" (renamed|re-cut, <time>)`, in `bin/toli task show`),
so no rename or re-cut moves a task's branch without a record, and `bin/toli commit|push|pr --task T<n>` and
`workspace prepare` all act on that one branch (a renamed worktree
branch is what push sends unless `--head` says otherwise). It follows only a related branch: the recorded branch is
gone, and the checked-out branch's reflog records renaming it (in one step or several), or the workspace's HEAD reflog
records moving from it to the new branch, which shares history with the base and carries every commit the old branch
had then (merged or cherry-picked). Any other branch is unrelated, and commit, push and pr create refuse it, saying
why: a detached HEAD; a second branch while the recorded one still exists; the task's base branch, the project's
working branch or origin's default branch; another live task's branch or one checked out in another worktree; history
apart from the base; or a cut that drops the task's commits. So a push never sends a branch the task's commits are
not on. A later round that starts over without them (the earlier round's fix covered by another change, say) gets
its branch from `workspace prepare T<n> --rebase-to <branch> --new-branch --drop-commits` below, never from a hand
cut, and the refusal names it.

A re-cut onto a name of your choosing that keeps the old branch, or leaves out commits on purpose (already landed
elsewhere), is one toli does not follow by itself: with the workspace on the new branch, `bin/toli workspace prepare
T<n> --adopt-branch <name>` records it as the task's branch, with the same note on the task (`(adopted by workspace
prepare --adopt-branch, <time>)`), and leaves the old branch alone; commit, push and pr act on `<name>` from then on,
and the refusal above names the command. It needs neither the old branch gone nor its commits carried, nor a reflog
record of the cut, but refuses a `<name>` that does not exist, that the workspace is not on, that is the base,
working or origin's default branch, that another open task records or another worktree has out, or whose history is
apart from the base. Never fall back to plain `git commit` to get past the refusal.

A task worktree its jawan left off the task's branch, when the task is dispatched again (`bin/toli spawn --task`, the
tick's re-dispatch of a dead jawan): a branch naming the task (a jawan's `<branch>-r2` for a second round) becomes the
task's branch and is recorded; a clean detached HEAD whose commit a branch or remote holds (a verifier that checked
out the commit it verified) is switched back to the task's branch. Another task's branch, uncommitted changes on a
detached HEAD, or commits only that HEAD holds are refused (`... is on ..., not ...; ask what to do`), so no work is
lost.

Under `--mode pr` or `no-mistakes` a per-task strategy lands each task branch through a PR/MR. Under `--mode commit`
the task branch is committed and pushed (on the user's word or a standing push grant) for the machine that cuts the
project's releases to merge, with no PR/MR; setting a strategy never changes the mode.

`same-branch` is the recommended default: many jawans work in one clone at once, each `bin/toli commit` builds its
commit from the branch tip in a private index with only its own paths, and refuses when the branch moved twice, a
recent commit would be reverted, a lock file does not parse, or a secret is staged
([cli.md](cli.md#landing-work)). A branch another commit moved forward meanwhile is retried once from its new tip, but
one moved back or rewritten while committing (a hook or tool reset it) is refused with both commits named and left
where it was found, so no commit is silently dropped. That design scales to many fast parallel agents; a worktree per
task does not (a full checkout, dependency install and build per task, and merges at the end). `worktree-per-task`
stays an opt-in for a project whose owner wants a branch and PR/MR per task with tasks side by side; toli never picks
it by default, and toli itself never uses worktrees.

- `bin/toli spawn --task T<n>` prepares the workspace (or `bin/toli workspace prepare T<n>` for native subagents)
  and records it on the task; the brief carries the strategy, path, and branch, and the verifier reuses it.
  Task branches start from the base branch: the project's `--base-branch`, else its `--branch`, else the branch the
  clone is checked out on (unless that is a task's own branch: one a task records or one naming a task of the
  project), else origin's default branch (origin/HEAD, asked of origin when the clone has no record of it, else
  `main` or `master`). `git fetch origin <base>` runs first, and the branch starts with no upstream from the local
  `<base>` when it is at or ahead of `origin/<base>` (a catch-up merged here and not pushed yet counts), from
  `origin/<base>` when the local branch is missing or strictly behind it, so a clone whose own base is behind never
  seeds a stale task, and from the local `<base>` with a warning naming both shas when the two have diverged (without
  that ref on origin it starts from the local base, with a warning). A project whose fixed `--branch` is a
  per-machine nightly or release branch whose tasks should start from the mainline sets `--base-branch main`. A live
  task prepared
  under an earlier strategy keeps its recorded workspace when the project switches strategy; the new one applies to
  tasks prepared afterwards, and switching never touches the clone. A live task with no recorded workspace (dispatched
  before the switch) whose clone is checked out on a branch
  naming it (`T375` in `shop/m1/T375-e2e-proof`) keeps the clone: `workspace prepare`, `commit --task` and
  `push --task` record it as its workspace on that branch, unless another live task records the clone.
  Never toggle a project's strategy to land such a task: nothing needs it. A switch from a per-task strategy to
  `same-branch` while a live task still works in its per-task workspace counts as such a toggle: `project set` says
  so, and `workspace prepare` (so `spawn --task`) refuses every task without a workspace of its own until the project
  switches back, naming the command, since a task prepared then would be recorded on the shared clone for good. When
  the switch is meant to stay, on the user's word, `project set <p> --workspace same-branch --keep` ends the toggle
  and new tasks get the clone. `project set --workspace` waits for a `workspace prepare` in progress (they share the
  project's workspace lock), so a prepare never mixes the old strategy and the new one.
  `bin/toli workspace prepare T<n> --reset` re-derives a live task's workspace from the project's current strategy
  when it was recorded under another one; it refuses while the recorded task branch holds commits its base lacks or
  uncommitted changes, or while the task's recorded worktree still exists, clean or dirty (only `workspace prune`
  removes a task worktree, once the task is finished), and leaves the clone's files as they are.
  `bin/toli workspace prepare T<n> --rebase-to <branch> --new-branch` rebuilds a task's work onto another base
  (a new nightly the old branch cannot catch up with) without a new task: it replays the task branch's commits its
  recorded base lacks onto `<branch>` (fetched from origin first) in git's object store, keeping authors and
  messages and dropping commits `<branch>` already holds, then makes `<task branch>-r<n>` (the first free `n` from 2,
  locally and on origin; an `-r<n>` suffix is replaced, not stacked) at the result, switches the task's worktree or
  clone to it and records it with `<branch>` as the task's base. The old branch stays exactly where it was: never
  reset, deleted or force-pushed. It refuses, changing nothing, on a conflict (naming the commit and its conflicting
  paths), on uncommitted changes in the workspace, on merge commits in the task branch, and for a task with no task
  branch of its own. With `--drop-commits` it replays nothing: `<task branch>-r<n>` starts at `<branch>` with none of
  the task's commits, for a later round that starts over on another base (the earlier round's fix covered elsewhere,
  only new work kept), and `commit|push|pr --task` act on it from then on; the old branch is kept as above.
- `branch-per-task` refuses to switch the clone while another active or held task of the project uses it on a
  different branch, or while the clone has uncommitted changes; use `same-branch` for parallel tasks.
- On macOS, preparing a worktree excludes `projects/.worktrees/<project>/` from Spotlight (a `.metadata_never_index`
  file) and Time Machine (the sticky exclusion attribute `tmutil addexclusion` sets), so each worktree's `target/`,
  `node_modules/` and `dist/` are never indexed or backed up. A failed exclusion only warns.
- `bin/toli commit|push|pr create <project> --task T<n>` act in the task's workspace (commands run from inside a
  task worktree find it themselves). Per-task projects refuse a commit without `--task`, except on a branch
  [Committing on another branch](#committing-on-another-branch) accepts.
- A release train on a per-task project: its one long-lived task works in the clone on the project's fixed
  `--branch` (a nightly or release branch) while every other task gets its own task branch.
  `bin/toli workspace prepare T<n> --same-branch` (on the user's word) pins that task to the clone, whatever the
  strategy and the task's status; spawn prepares it there, and `bin/toli commit <p> --task T<n>` commits there with
  the fixed-branch check. Pinning refuses while the task's own task branch holds unlanded work or its worktree still
  exists, clean or dirty (toli never removes an unfinished task's worktree; `workspace prune` does once the task is
  finished); `workspace prepare T<n> --reset` drops the pin. So the other tasks start from the
  mainline rather than the release branch, `bin/toli project set <p> --base-branch main` names the branch task
  branches start from and PR/MRs target (the name as on origin, never `origin/main`); `--base-branch none` goes back
  to `--branch`. A task keeps the base it was prepared from.
- Pushing the task branch and opening its PR/MR need the user's word for that change, unless the project carries an
  explicit standing grant ([delivery.md](delivery.md#standing-grants)). Without one, the verifier commits and holds
  the task with the question.
- `bin/toli workspace list [--project p]` shows each task worktree with its task status, branch, merged state and
  cleanliness. `bin/toli workspace prune [--project p] [--dry-run]` removes worktrees of done/dropped tasks that have
  no uncommitted or untracked (non-ignored) files and whose HEAD is reachable from the base (local or origin; the local
  task branch is then deleted at that tip, unless another worktree has it checked out) or from the task's own branch on
  origin (the local task branch is then kept). It first fetches the base and each finished task's branch from origin,
  one refspec at a time, all within 60 s in total; a task branch counts as pushed only when that prune's fetch of it
  succeeded, so an unreachable origin, a timeout, or a branch deleted or moved on origin keeps the worktree (a tracking
  ref left from an earlier fetch is never trusted). It removes with plain `git worktree remove` (no `--force`), so
  git itself refuses a locked worktree or one that changed meanwhile. A worktree with submodules (checked out, or a
  submodule git dir left under the worktree's own git dir) goes only when every checked-out submodule, nested ones
  too, has no changed or untracked files of its own (whatever `submodule.<name>.ignore` hides from the superproject)
  and no git operation in progress, and every submodule git dir has no commit (HEAD, branch, tag or stash) that is on
  none of its remote-tracking refs; then one `--force` passes git's blanket refusal of submodules, which still refuses
  a locked worktree. Ignored files (build output) are not work and go with the worktree. It keeps live worktrees
  (queued, active, held, or no task record), a detached HEAD that is not on the base, a worktree with a merge,
  cherry-pick, revert, rebase or bisect in progress, and one whose path is or runs through a symlink, and never
  removes unlanded work, with no flag to override it. Each line names why:
  `removed<TAB><p>/<T><TAB>landed on <base><TAB>branch … deleted`,
  `removed<TAB><p>/<T><TAB>pushed to origin<TAB>branch … kept`, `kept<TAB><p>/<T><TAB><reason>`, or
  `kept: <path>: N unlanded commits / M dirty files`, which goes at a later prune once it is landed or pushed, and
  clean.
- After the worktrees, `workspace prune` deletes the clone's landed local branches of this machine's own: toli's task
  branches (`toli/<machine>/…` and the project's `--task-branch` pattern with this machine's name; the legacy
  `toli/<id>-…`, or a pattern without `<machine>`, only for a task in this machine's own task list) and its
  `<project>/<machine>/…` work branches, never the project's main, working, base, landing or release branches nor
  another machine's. It fetches origin's default, base, working and landing branches (within the same 60 s), and a
  branch goes only when origin's copy of one of them holds its content: its tip is an ancestor, or it has no merge
  commit and every commit has an equivalent patch there (`git cherry` shows only `-`, as after a squash or rebase
  merge). It
  keeps a branch checked out in the clone or in any worktree (with or without uncommitted changes), one a live task
  records, and one with a commit origin lacks. Each deleted branch is first saved as a verified bundle,
  `data/projects/<p>/branch-bundles/<branch, / as __>-<sha>.bundle`, holding only what origin's branch may lack;
  `git fetch <bundle> refs/heads/<b>:refs/heads/<b>` in the clone brings it back. The branch is deleted only at the
  tip it checked. Lines: `deleted<TAB><p><TAB>branch <b><TAB><how it landed><TAB>bundle <path>`,
  `kept<TAB><p><TAB>branch <b><TAB><reason>`. `--dry-run` changes nothing and prints `would remove` and
  `would delete` for what would go.
- The tick starts `bin/toli workspace prune` in the background every 6 hours (`--dry-run` under `TOLI_DRY_RUN=1`),
  one line per action in `logs/workspace-prune.log`, after a line with the time it started.
- `bin/toli project set --all --workspace <s>` applies one strategy to every project; each keeps its mode.
- Pre-strategy projects keep their behaviour: `bin/toli migrate` records `branch-per-task` for `pr` and branchless
  `no-mistakes` projects, `same-branch` for the rest.

Examples:

    # blog: everyone on the one clone, committing on the fixed branch nightly
    bin/toli project set blog --workspace same-branch --mode commit --branch nightly

    # shop: a worktree and branch per task, published as a GitLab merge request; push/MR only on the user's word
    bin/toli project set shop --workspace worktree-per-task --mode pr --branch main --standing-push no --standing-pr no

For shop, `bin/toli spawn --task T42 ...` creates `projects/.worktrees/shop/T42` on
`toli/T42-<slug>` from `main`; after verification the verifier holds T42 asking to push and open the MR, and on the
user's word a jawan runs `bin/toli push shop --task T42 --word "<the user's word>"` and
`bin/toli pr create shop --task T42 ...`. Without `--word` or a standing push grant, `bin/toli push` refuses.

### Committing on another branch

`bin/toli commit` lands on the project's working branch (or, under a per-task strategy, the task's own branch), and
on three more without a `project set --branch` round trip or a plain `git commit`:

- `--branch <b>`: the branch a brief names (a release branch, a per-task piece branch). When the checkout is on
  `<b>` the commit lands there as usual. When it is not, `<b>` must be an existing local branch that no worktree has
  out: the commit is built on `<b>`'s tip in a private index and moves only `refs/heads/<b>`, leaving the checkout's
  HEAD, index and working tree alone (the named paths are still read from the working tree; `--patch` hunks need
  none), so a shared same-branch clone never switches. Every guard still runs on it: secrets (over the commit's own
  changes from `<b>`'s tip, never what the checked-out branch and `<b>` differ by), lock files, the revert check
  against `<b>`'s own recent commits, the pre-commit and commit-msg hooks, and both parents for `--merge`
  (`--resolved` included; a `git merge` in progress in the checkout is not adopted). The flag works with `--task`
  (where `<b>` must be the task's own branch, checked out in its workspace: one task per branch) and `--merge`.
- The running task's own branch: the clone on the task's branch by the project's `--task-branch` pattern, any
  machine, or `toli/<T-id>-<slug>`, for the task `--task` names or the jawan runs for; another task's branch stays
  refused.
- A release branch the project declares: `bin/toli project set <name> --release-branches "release/*,hotfix-*"`
  (globs; `*` matches any run of characters, `/` included; `none` clears them).

Still refused: a checkout that switched branch between the check and the commit (or switched onto the `--branch`
branch); a detached HEAD without `--branch`; and `main` or origin's default branch, by flag or release pattern,
unless the project's mode is `commit` or it is the project's own fixed `--branch` (a `pr` or `no-mistakes` project's
mainline moves by a reviewed merge). A project with a fixed working branch keeps its rule for commits without the
flag. toli's own checkout takes `--branch <b>` too, only while on `<b>` and never for `main`, and `--patch-out` takes
none. Each refusal names the flag that lands the commit when the brief does name the branch the checkout is on.

`bin/toli push <p> --branch <b>` still pushes only from a checkout on `<b>`. To push a commit the checkout is not on,
name it: `bin/toli push <p> --sha <commit> --to <b>`. When the checkout's HEAD has another tree, toli cannot run the
project's declared check or `--gate` on the pushed tree, so each must already have a sealed pass on exactly that tree
(`bin/toli gate run <p> --recipe "<recipe>"` in a clean checkout at the commit; `bin/toli gate check` shows it), else
the push is refused naming the command. The pre-push hook still runs as on any push, never skipped silently; the push
is never forced, needs the same `--word` or standing grant, and is recorded in the push log like any other.

To offer work from a clone on another branch as a new branch cut from a base (several fixers sharing one same-branch
clone, each sending its fix from `origin/main`), name the new branch and its base:

    bin/toli commit app --branch wf/app-1234-fix --from origin/main -m "Fix the login redirect" -- src/login.ts

It takes the named paths' working-tree change against the checkout's HEAD (not the branch's earlier commits), applies
it onto `<base>`'s tree in a private index, runs every check of a plain commit on the result and creates the branch
with that one commit; the checkout stays on its branch with its index and working tree untouched. A change that does
not apply onto `<base>` (it touches lines only the clone's branch has) is refused, naming both, as is a branch that
already exists: commit on an existing branch from a checkout on it.

## Live-stack mode

A `same-branch` project whose dev stack rebuilds itself on save (a backend under a file watcher, a hot-reloading
frontend dev server) can run many jawans at once, 8 to 16 per machine, against that one running stack instead of each
jawan building and testing on its own:

    bin/toli project set app --live-stack yes      # --live-stack no turns it off

`live-stack=yes` shows in `bin/toli project list` (`liveStack` in `--json`). For such a project:

- The notes carry a `## Live stack mode` section with the exact start, logs and health commands (the stack runs as
  a long-lived service on each machine: detached, with a restart policy, so it outlives the session and comes back
  with the machine's container runtime after a reboot).
- Every code brief keeps the `## Live stack` section of [brief-template.md](brief-template.md): write code in the
  shared checkout, never run your own full build/test/lint while coding, commit only your own paths, follow the live
  logs and fix every compile or runtime error your change caused (other jawans' errors are theirs: tell them by agent
  message), and once the stack is green with your change in it, run your browser tests against it and your own scoped
  tests. The full check runs once per machine, at integration or before a push. `bin/toli spawn` warns when a
  live-stack project's code brief has no `## Live stack` section.
- Its spawned jawans run without the heavy-build slot shim (src/jawans/env.ts): the machine's one build is the
  stack's; their scoped test builds share the checkout's build folder, where cargo's own lock already runs them one
  at a time, still capped at `capacity.cargoJobs`. Its gates and pushes skip the slot too, at the same cap
  ([fleet.md](fleet.md#heavy-build-slots)), and every heavy build on the machine pauses the stack's auto-rebuild
  while it runs (below).
- The machine's jawan cap must fit the team: set `capacity.maxRuns` in `config/machine.json` to the number of
  jawans the machine runs at once (16 for 8-16 jawans; the default is a quarter of the cores, [fleet.md](fleet.md)).
  Spawns beyond it queue.

### Pausing the stack during a build

A heavy build anywhere on the machine (a gate, a push check, `bin/toli build-slot -- <command>`, a cargo through the
shim or the rustc wrapper, in this checkout or in any other project's) compiles beside the stack's own recompile, and
together they can take the machine far past its cores and memory. So while any such build runs, toli pauses the
auto-rebuild of every live-stack project's stack the way it is declared, and resumes each when the last build on
the machine ends, whether it passed, failed, was stopped or timed out:

    ## Live stack mode
    - Start: `docker compose up -d`
    - Pause: `docker compose pause backend`
    - Resume: `docker compose unpause backend`

    bin/toli project set app --pause-during-builds app-frontend --stop-during-builds app-backend

`- Pause:` and `- Resume:` (in the notes' `## Live stack mode`, each command in backticks, both or neither) run with
`sh -c` in the checkout; the containers set with `--pause-during-builds` are paused with `docker pause`, and those set
with `--stop-during-builds` stopped with `docker stop` and started again with `docker start`. Any of them may be
declared. A paused container keeps its memory, which a build near its memory cap may need: stop the ones that hold
much (a dev server, a backend under its watcher); a container set both ways is stopped. Name only the services that
rebuild, never a database: toli touches only the containers named, and never removes one. With nothing declared the
builds run beside the rebuilds, and toli says so once (`toli: <project>: live-stack mode, but nothing says how to
pause its stack ...`).

Several builds count as one pause: the first pauses, the last resumes, each counted by its pid in
`state/build-slots/live-<project>.json`, which also keeps the resume command and the paused and stopped containers,
so a resume never needs the notes. A build killed outright (SIGKILL, a crash) cannot resume: the next build's end,
any freed slot or the minute tick sees its pid gone and resumes the stack. A failed pause is warned about and the
build runs anyway; a failed resume prints the command that fixes it and is retried at those same moments.

A command in this checkout that is not cargo (browser tests through `bin/toli build-slot`, a gate or push check) uses
the stack, so toli keeps it running for that command: it resumes the stack if another build paused it, and no build
pauses it until the command ends ([fleet.md](fleet.md#dev-stacks-and-heavy-builds)).

## Dev stacks that rebuild on save

A project that is not in live-stack mode can still have a dev container that recompiles on every save. Left alone it
competes with the heavy builds that hold a build slot (a gate, `just verify`, a jawan's cargo). Name it in the
project's settings and toli pauses or stops it for as long as a build holds a slot:

    bin/toli project set app --pause-during-builds app-frontend --stop-during-builds app-backend
    bin/toli project set app --pause-during-builds none        # pause nothing any more

Each flag takes container names separated by commas (`docker ps` shows them; backticks are dropped), each one name
only: anything else (`app-frontend (the vite watcher)`) is refused and nothing is written. `bin/toli project list`
shows them (`pause-during-builds=app-frontend stop-during-builds=app-backend`). List only the watch or dev containers
(never a database): they are paused with `docker pause` or stopped with `docker stop`, and unpaused or started again
afterwards, data kept, never removed. A paused container keeps its memory; a stopped one frees it. The details, and
what happens when a resume fails, are in [fleet.md](fleet.md#dev-stacks-and-heavy-builds), as is why a project's own
browser tests, gate or push check keep its stack running. A live-stack project's containers are used for every heavy
build on the machine instead ([above](#pausing-the-stack-during-a-build)).

toli never reads container names out of the notes. An older toli read them from `- Pause during builds:` and
`- Stop during builds:` lines in the notes' `## Local stack` section, word by word, so prose around the names was
taken for containers. `bin/toli migrate` (which `bin/toli upgrade` runs) moves such a line into the project's
settings when it is a plain comma-separated list of names, and names each line it could not move with the `project
set` command to run instead; the lines stay in the notes, unread, until you delete them.

A container's cargo never sees toli's cargo shim, rustc wrapper or `CARGO_BUILD_JOBS`: it compiles with the
container's own environment, at one job per core of the machine. While a build holds a slot it is paused or stopped
as above; while it rebuilds and no build holds a slot, a build that wants one counts it as busy (on Linux, where the
host sees a container's processes) and waits for it to finish ([fleet.md](fleet.md#builds-outside-the-slots)). To cap
its width too, give the container one slot's share in its own environment: `CARGO_BUILD_JOBS` in its compose file at
the machine's `capacity.cargoJobs` ([fleet.md](fleet.md#heavy-build-slots)).

## Verify-only machines

A machine whose lead reviews a project's work but no longer builds or ships it (too small for the project's build, or
kept as its code-review verifier) marks that project verify-only, on that machine:

    bin/toli project set app --role verify-only      # --role full takes ship work again

`role=verify-only` shows in `bin/toli project list` (`"role": "verify-only"` in `--json`). The role is this
machine's own choice, kept in its `data/projects.json`, and published with its resources (`verifyOnly` in
`bin/toli resources --json`, `verify-only <p>` in `fleet status`), so every other machine sees it. No ship task for
the project is then placed on it; scout, review and verify work still is. Verify work (a verifier checking ship work
another machine made, `docs/verify-brief-template.md`) is marked explicitly: `bin/toli delegate <machine> "Verify
..." --brief <file> --project app --for T<n> --verify`. It is ship shape, so a lead forwarding a delegated verify
task on keeps the mark (`--for` that task), and the receiving lead dispatches a verifier (`spawn --work verify`). A
title starting with "Verify" without `--verify` is ship work like any other. For ship work of the project:

- `bin/toli pick --project app` (ship by default; `--shape scout` for review work) passes it over with
  `verify-only for app: it takes no ship work for it`.
- `bin/toli fleet queues` shows `verify-only app` on its row, and a suggestion to hand work to it says it takes no
  ship work for app.
- The balancing offers (`queue: offer work to <machine>`) list no ship task of app for it; a scout task's command
  carries `--shape scout`, a verify task's `--verify`. Its own ask for work names the projects it takes no ship work
  for.
- `bin/toli delegate <machine> ... --project app` with ship work (the default shape, or the `--for` task's when
  `--shape` is not given), including a lead forwarding a delegated task on, is refused before anything is sent:
  `not sent: <machine> is verify-only for app (it takes no ship work for it); next by queue: <other machine> (...);
verify work goes with --verify; --force sends it anyway`. `--force` sends it anyway; the receiving task then notes
  that it came with `--force`.
- A delegation that still reaches it (sent while it was unreachable, or by an older toli without `--verify`) is
  handed back on arrival (`bin/toli task handback`, docs/sardars.md), with a reason that ends `verify work goes with
bin/toli delegate --verify`: its task is dropped there with the reason, and the delegator's `--for` task goes back
  to queued, never dropped, even when the work was forwarded through another machine first. The hand-back reaches
  that task even when it arrives (by peer message) before the delegation's own receipt: the task records the
  delegation as `sending` from the moment it is sent ([sardars.md](sardars.md)).

## Release catch-up

Every machine works on its projects' latest release. When a project's main carries a new `vX.Y.Z` tag, each machine
with the clone merges that release into the project's working branch, so long-lived work never drifts hundreds of
commits behind main between releases.

- **Trigger.** The tick starts `bin/toli catch-up scan` in the background every 10 minutes (log:
  `logs/catch-up.log`). It fetches each project's main and tags from origin and takes the newest `vX.Y.Z` tag on
  `origin/<main>` (main: the project's `--base-branch`, else origin's default branch). A Sardar that hears of a
  release (another machine's notice) can run `bin/toli catch-up scan <project>` at once.
- **Only the working branch.** The release goes only into the project's configured working branch,
  `bin/toli project set <p> --branch <b>` (say `<p>/<machine>/nightly`), never main itself. Every other branch
  checked out for the project here (the branch the clone is on, a live task's fix or PR branch) is never merged
  into; the scan logs one line for each that lacks the tag, `<b>: skipped: not <p>'s working branch (<working>)`
  (`none set: ...` when the project has no `--branch`, which gets no catch-up at all). A branch that already
  contains the tag needs nothing. A working branch whose tip is already on `origin/<main>` is
  `skipped: already on origin/<main> (<tip>)` by the scan and by the merge: no jawan starts and nothing is merged;
  once it gets new work it is caught up again.
- **A per-task project's base.** With `--workspace branch-per-task` or `worktree-per-task`, `--branch` is the base
  the tasks' pull requests target (say develop) while releases are tagged on main. Such a branch takes only a
  release already on its origin copy (`origin/develop` carries the tag: the release was merged back there), never
  one straight from main, which would bring main's own commits into every pull request on it:
  `develop: skipped: v1.2.3 is not on origin/develop, ...`, tried again on the next scan (T2800).
- **One jawan.** For the branches behind the tag, the scan writes `data/projects/<p>/briefs/catch-up-<tag>.md` and
  starts one catch-up jawan through the normal `bin/toli spawn` path (queued while every jawan slot is busy; on a
  machine whose `lead.dispatch` is `subagents`, the brief goes to the lead's inbox instead). While that run is live
  no second one starts, whatever new tag appears; each branch is handed to one run per release. A machine marked
  full starts none until it is not. state/catch-up.json keeps what was handed out. The brief's `## Processes` section
  holds the jawan to rule 2: it signals no process it did not start, waits on its own push by its own pid, and stops
  its own push or hook only through that command's process group.
- **One merge run per release.** Whichever source starts it, at most one queued or live run merges a tag on a project
  clone (a run with the project, or one whose `--cwd` is in the clone). A brief merges a tag when a line of it, the
  title included, says merge (merges, merged, merging) and names the tag as a whole release name (`v1.2.3`, never
  inside `v1.2.30` or `v1.2.3-rc.1`): `# Nightly: merge v1.2.3`, or an explicit `Merges: v1.2.3` line. A brief that
  only mentions the tag (`Hotfix: regression since v1.2.3`) merges nothing, and a run in a task worktree
  (`projects/.worktrees/<p>/<T>`) works on its task's branch, so neither counts. A job brief that says only "merge
  the latest tag" names no tag and is not seen; write the tag into it. The scan and `catch-up merge` hold every
  branch while another such run merges the tag (`held (run <id> (queued) merges <tag> by its brief)`): a scheduled
  job's merge run needs no task. In turn `bin/toli spawn` refuses a run whose brief merges a tag a queued or live
  catch-up run merges, naming that run (`refusing: release catch-up run <id> (queued) merges <tag> on <p>`). Both
  check under the jawan-slots lock spawn records runs under, so of two starts in the same second the later one sees
  the first. A task run is checked where it will work before its workspace is prepared, so a refused spawn never
  switches the shared clone, and `--replace` stops the task's live run only under that lock once the check passed, so
  a refused spawn never leaves the task without its jawan. A run for another tag is not affected.
- **Checked out and free, or skipped.** The jawan runs in the project clone and touches only branches checked out on
  this machine. A branch that is not (a same-branch clone switched to another branch, say a release train's) is
  `skipped: not checked out here`: no jawan starts for it, nothing is merged, checked, built or pushed, and the next
  scan tries again. A branch is held, skipped by the scan and again by the jawan and tried on the next scan, while:
  another live jawan works in its checkout (a running spawn run's directory, or the task workspace of a live subagent
  that has not finished, see the push guard below; a queued run works nowhere yet), or a live run works in the project
  clone itself; a `bin/toli push` or gate runner from its checkout is running
  (`bin/toli push pid <n> of <b> works in it`, `bin/toli gate pid ...`: its pre-push hook or recipe tests that tree,
  for hours on a big project, T4675, T4680);
  a live native subagent is recorded on an active task of the project (`task start --agent`, the same signal
  `capacity.maxRuns` counts), wherever it works; its checkout has uncommitted changes to tracked files, or
  commits on neither `origin/<branch>` nor main other than earlier catch-up merges
  (`1 commit on <b> not on origin/<b>`; a branch origin lacks is judged by its changes alone); or an open (queued,
  active or held) task of the project already plans this merge: its title or brief (`briefs/T<n>.md`) names the tag,
  or a catch-up note handed it the merge (a held task's merge waits on the user's word, not on the catch-up). A
  catch-up dispatched on a task passes `--task <T-id>` (a spawn run's `TOLI_TASK` counts), so that task's own jawan
  never holds it.
- **The merge.** The jawan runs `bin/toli catch-up merge <p> --tag <tag>`: per branch, a `git merge-tree` dry run
  first; a conflict merges nothing, leaves the work as it was, notes the conflicting files on the branch's task (its
  owner merges before the next push), and is in the jawan's report to this machine's Sardar. A clean merge lands
  through `bin/toli commit`'s `--merge` with the project's commit hooks (rule 6), in the branch's own checkout. Its
  message is `Merge <tag> into <branch>`; a hook that refuses it is reported like a conflict, never bypassed.
- **Hooks that demand a trailer.** A project whose commit-msg hook requires a trailer line on some commits (say, any
  that touches its protected quality paths, which a release's main often does) sets the line once:
  `bin/toli project set <p> --catch-up-trailer '<Key>: <text>'`. Every catch-up merge message then ends with it,
  `{tag}`, `{base}` (the release branch) and `{branch}` filled in, e.g.
  `--catch-up-trailer 'Quality-change: merge of release {tag} from {base}'`. The hook still runs on the message and
  still judges it; `--catch-up-trailer none` drops the line. A merge the hook refuses while no trailer is set says so
  in its report.
- **Checks and push.** In each checkout it merged, the jawan then runs the quick checks,
  `bin/toli project set <p> --catch-up-checks "<command>"` (else the ones the project's notes name; heavy commands
  under `bin/toli build-slot`). It pushes a branch only when the plan prints a `push` line for it: the branch is
  already on origin, it is not main, and the project has a standing push grant on this machine
  (`--standing-push yes`); the push is
  `bin/toli push <p> --branch <b>` with the normal hooks, never forced, and refuses before any hook runs when the
  checkout is on another branch. Otherwise the merge stays local and the report says why. The scan and the tick
  never merge or push.
- **A merge whose checks fail is undone.** The plan prints, per merged branch,
  `if the checks fail: bin/toli catch-up undo <p> --branch <b> --merge <sha>`, and the jawan runs it on a failure.
  It takes back only a merge this machine's catch-up recorded making (state/catch-up.json), into whichever branch
  (one that is no longer the working branch too), only while it is still the branch's tip, not on origin's copy of
  the branch, and the checkout has no uncommitted changes to tracked files
  (someone's edit is never carried across): the branch moves back to the merge's first parent with
  `git reset --keep`, and the branch's task gets a note. A merge with work on top of it, or any commit it did not
  make, is refused and left as it is.
- **Boxes that cannot run the push gate.** A catch-up push runs the project's pre-push hook like any push. Where that
  hook checks everything main changed in the merge (heavy builds and tests a small machine's capacity forbids), the
  catch-up must not depend on it: declare the merge-in push light in the hook (`# toli-light-push: NAME=VALUE`,
  [delivery.md](delivery.md#gates-long-checks-run-once-per-tree)) when the project has a quick mode for it, or set
  `bin/toli project set <p> --catch-up-push no` on that machine. Then every catch-up merge stays local and is
  reported; the branch takes the release at its own next push, or the machine that lands it re-merges. Scoping a merge
  commit's checks to the branch's own changes belongs in the project's hook.
- **Opt out.** On by default (a project without release tags has nothing to catch up to).
  `bin/toli project set <p> --catch-up no` turns it off on this machine; `--catch-up default` turns it on again.
  `project list` shows `catch-up=no`, the checks and the trailer (`catchUp`, `catchUpChecks`, `catchUpTrailer` in
  `--json`).

## Build check

Every project declares one command that proves it builds, and toli runs it before any jawan's work lands or leaves the
machine:

    bin/toli project set <p> --check "<command>"     declare it (none clears it); per machine, in data/projects.json
    bin/toli project check <p> [--task T<n>]         run it on the checkout's files as they are, once per tree

- **What it is.** The project's full build and tests as its production build runs them, not only in-clone tests. For a
  Go service `go build ./... && go vet ./... && go test ./...`; a Node app `npm run build && npm test`; a Rust
  workspace `cargo check --workspace` plus its tests. A repo that ships a container image builds the image too
  (`docker build .`): the image is built from what `.dockerignore` lets in, so a file it strips (a `go.sum`, a lock
  file) breaks only that build, which an in-clone build never sees. Heavy steps go through `bin/toli build-slot --`
  as usual; a live-stack project declares its scoped tests and Health check, the stack's one shared build staying as
  it is.
- **Once per tree.** The check runs as a gate ([delivery.md](delivery.md#gates-long-checks-run-once-per-tree)): in one
  heavy-build slot, keyed on the git tree of the exact files it ran on, its pass sealed by this installation's gate
  runner. The same files never run it twice: a pass at `project check` is reused by the commit, by `bin/toli push`
  and by `pr create`. A failed, stopped or forged run never counts, and a pass whose files changed while it ran is
  recorded failed.
- **Commit.** `bin/toli commit` lands only files the check passed on: a pass on exactly the tree being committed, or,
  in a shared same-branch checkout, a pass on the checkout's files that held every committed file exactly as committed
  plus other jawans' uncommitted edits. The second prints which other paths the pass included; the exact commit is
  then checked again by the push gate before it leaves the machine (a second checkout to check it alone would break
  hard rule 5). Anything else is refused with the command to run: `run bin/toli project check <p> in the checkout
first`. A pass on other files (an edit after the check) does not count, and a tree the check failed on is refused
  whatever an earlier pass covered. Merge commits (`--merge`) are checked the same way, on the merged files: start the
  merge in the checkout (`git merge --no-commit <ref>`), resolve it, run the check, then commit with `--merge <ref>`;
  a merge only `git merge-tree` built is refused, since the checkout never held its files. A merge in progress lands
  only on a check run while it was in progress, at the same HEAD: a pass on the same files from before it started
  is run again (`project check` says so), and the commit refuses it until then.
- **What the check is told.** Every check gate (`project check`, the push gate, `gate run`) runs the command with
  `TOLI_CHECK_BASE`, the merge base of HEAD with origin's copy of the project's integration branch
  (`--integration-branch`, else the branch origin's HEAD names), so a command that checks only what changed sees the
  whole range the branch changes, and `TOLI_CHECK_COMMIT`, the commit the checked files make: HEAD itself on a clean
  checkout, else an unreferenced commit of exactly those files on HEAD (and the merged commits). `project check` is
  also told, during a `git merge`, `TOLI_CHECK_MERGE`, the commits it merges (MERGE_HEAD); with no integration branch
  known its `TOLI_CHECK_BASE` is HEAD, the commit the checked files land on, and the push gate's is empty, as is the
  push gate's `TOLI_CHECK_MERGE`. The files are not committed yet, so a command that checks only what changed must
  scope on `git diff --name-only $TOLI_CHECK_BASE` (the merge's changes included) or run in full: one that scopes on
  committed ranges (`<base>..HEAD`, the previous commit) sees HEAD before the merge and skips what the merge brings. A
  command that judges committed content rather than the working tree (a push gate over `<base>..<tip>` or the tip's
  index) takes `${TOLI_CHECK_COMMIT:-HEAD}` as its tip, so it judges what the commit will hold: a commit that fixes
  what HEAD breaks (migrations renamed after a merge) is not refused by the very check it fixes. A pass counts only
  against the base it was told (the commit, the push, `pr create`, `gate check` and the pre-push hook's skips all
  compare it): after origin's branch moves the same files are checked again rather than reusing a range that no
  longer matches (`gate run` says so, with a `rescope` line in `logs/gates.log`). A pass recorded before toli recorded
  the base counts for none, so each check runs once more after the upgrade.
- **Push.** Every branch push (`bin/toli push`, the catch-up's too) runs the check as a gate on HEAD's tree first,
  waiting for a shared checkout to match HEAD as `--gate` does, and pushes exactly the commit it passed on. A
  `--gate "<recipe>"` of another recipe runs after it. A tag push runs no gate (it tags a commit already gated). A box
  that cannot run the check sets `--catch-up-push no` and leaves pushing to one that can.
- **PR/MR.** `bin/toli pr create` refuses until the check passed on the tree of the local HEAD the PR shows (`bin/toli
push` leaves that pass behind). no-mistakes runs push through its own gate: its brief runs `bin/toli project check
  <p>` on the clean checkout first ([toli-nm skill](../.omp/skills/toli-nm/SKILL.md)).
- **Verifier.** The verify brief has the verifier rerun the declared check on the exact commit it lands, and, when the
  change touches build files (Makefile, Dockerfile, `.dockerignore`, CI config, dependency manifests), the project's
  full production build ([verify-brief-template.md](verify-brief-template.md)).
- **None declared.** Commits, pushes and PRs still go ahead, each with a loud `WARNING: <p> declares no build check`
  line; `bin/toli project setup <p>` shows a missing `check` item with a command suggested from the repo's build files
  (Go, Node, Rust; and the image build when it has a Dockerfile), doctor warns with the list, and digest counts the
  project among those that need setup. Setup only suggests: the user confirms the command, nothing is enforced
  silently.

## Build memory

Each heavy build runs in a slot capped at the machine's `capacity.buildMemoryMax`
([fleet.md](fleet.md#heavy-build-slots)). A project whose single compile unit needs more than that cap (one rustc
alone peaking at 12 GB where a machine caps builds at 6 GB) would be killed at the cap on every such machine. It
declares what one of its builds needs instead:

    bin/toli project set <p> --build-memory <MB>      (none: clears it)

shown as `build-memory=<MB>MB` in `bin/toli project list` (`buildMemoryMB` in `--json`, null when unset). It is kept in
this machine's `data/projects.json`, so each machine that builds the project sets it there. With it set:

- **A slot of the project's build** (a `bin/toli build-slot --` or cargo shim build in its clone or a task worktree, a
  gate or push check of it) gets the larger of the need and the machine's cap, when the machine can afford it: its RAM
  less its own memory floor (`capacity.minMemAvailableMB`). A cap of 0 (no cap) stays no cap. A machine that cannot
  afford it refuses the build before it waits or starts, naming the need, its RAM, its floor and its cap, never
  starting it only for it to be killed at the cap. A cargo that bypasses the shim and is caught by toli's rustc
  wrapper runs without a scope, so the need does not apply there.
- **Placement.** `pick --project <p>` and `delegate` pass over a machine whose RAM less its published floor cannot fit
  the need, as a placement check ([sardars.md](sardars.md#queues-decide-where-work-goes)); `--force` places it anyway.

Unset, nothing changes: every build gets the machine's cap and placement ignores build memory.

## Setting up an existing project

Projects registered before the interview, imported clones, and notes that drifted get the same treatment:

    /setup-project <name>                    (lead session)
    bin/toli project setup <name> [--json]   the checklist for one project
    bin/toli project setup --all [--json]    every project with gaps, and what each lacks

Example:

    myapp: needs setup
      [x] clone        projects/myapp on release/next
      [x] delivery     commit on the fixed branch release/next
      [ ] smoke        no smoke command in the notes (jawan)
      [~] freshness    notes last changed 41 days ago; re-check against the repo (jawan)

| Item          | Checked                                                                        |
| ------------- | ------------------------------------------------------------------------------ |
| `clone`       | the clone exists on this machine                                               |
| `delivery`    | the mode was chosen, not defaulted                                             |
| `branch`      | a fixed branch exists locally or on origin                                     |
| `forge`       | the forge is detected (required for `pr` / `no-mistakes`)                      |
| `forge-auth`  | `gh`/`glab` are authenticated, or Bitbucket credentials exist (single project) |
| `no-mistakes` | the clone has the `no-mistakes` remote (gate mode)                             |
| `hooks`       | each git hook the repo declares is installed ([git hooks](#git-hooks))         |
| `check`       | a build check is declared ([build check](#build-check)), or one is suggested   |
| `notes`       | `data/projects/<name>/notes.md` exists                                         |
| `test`        | a test command in the notes (a `- Test:` line, or any backticked test command) |
| `smoke`       | a smoke command in the notes                                                   |
| `local-stack` | a `## Local stack` section (commands, or `- None`)                             |
| `urls`        | a `## URLs` section (local and staging URLs, or `- None`)                      |
| `proof`       | a `## Proof` section (required evidence, screenshot widths)                    |
| `freshness`   | the notes changed within the last 30 days                                      |

`[x]` done, `[ ]` missing, `[~]` stale, `[-]` unknown but not needed in this mode. Each gap names who fills it: the
user (the lead batches every such question into one message) or a jawan (detected from the repo). `--all` and
`bin/toli digest` use the fast local checks only (no forge auth probe), so digest can say how many projects need setup.

## Git hooks

toli delivers through the project's own hooks: `bin/toli commit` runs its `commit-msg` hook and `git push` runs its
`pre-push` hook. A fresh clone runs none of them until they are installed, so toli looks for hooks the repo declares
and checks that git would run each one (an executable file where git resolves it, `core.hooksPath` honoured):

- Hook files in `.husky/` (husky): toli sets `core.hooksPath .husky/_` when husky 9 already generated `.husky/_`, or
  `.husky` for husky 8's `.husky/_/husky.sh`; else it runs the repo's own `node_modules/.bin/husky` with the arguments
  its `prepare` script gives husky; else, when every hook file there is executable and does not source `husky.sh`, it
  sets `core.hooksPath .husky`. Otherwise it prints the dependency install, which runs husky through `prepare`.
- A directory that a justfile, Makefile or `package.json` recipe, or a doc (`README.md`, `CONTRIBUTING.md`,
  `AGENTS.md`, `CLAUDE.md`, `docs/*.md`), sets `core.hooksPath` to: toli runs `git config core.hooksPath <dir>`.
- `.githooks/` that nothing names: toli prints `git config core.hooksPath .githooks`.
- `.pre-commit-config.yaml` (its `default_install_hook_types`, else `pre-commit`): toli prints `pre-commit install`.
- `lefthook.yml` (or `.toml`/`.json`, dotted or not) and its hook sections: toli prints `lefthook install`.

`bin/toli project add`, `project ensure` and `project setup <name>` install what they can and print a `hooks:` line
per declaration: active, or what is missing and the command that installs it. They never replace a `core.hooksPath`
already set to something else. `bin/toli project setup` lists a `hooks` item per declaration, and `bin/toli doctor`
warns about each clone whose declared hooks are not installed.

`bin/toli commit` stops a commit hook (pre-commit, commit-msg) still running after 300 s and refuses the commit. The
hook runs in a process group of its own, and the stop takes that whole group and every process the hook started
(a `cargo test` and its compilers, a `bin/toli build-slot` and the heavy-build slot it holds): SIGTERM, then SIGKILL
after 10 s to any that outlive it, and the refusal comes only once none is left, so nothing it started runs on
orphaned. A Ctrl-C or closed terminal stops the group the same way. A project whose hooks take longer sets its own
limit with `bin/toli project set <p> --hook-timeout <seconds>|none`
(`none`: no limit; `default` goes back to the machine's), shown as `hook-timeout=` in `bin/toli project list`
(`hookTimeoutSeconds` in `--json`). The machine's default for every project is `capacity.commitHookTimeoutSeconds` in
`config/machine.json` (seconds or `"none"`). The refusal names both settings. A project's limit is kept in this
machine's `data/projects.json`, so each machine that commits to a slow project sets it there: for example
`bin/toli project set <p> --hook-timeout 900` gives that project's pre-commit 15 minutes. This limit is only
for a project's commit hooks: toli's own `local/hooks/` scripts (post-init, pre-tick, post-tick, task-end;
[helpers.md](helpers.md)) keep their separate fixed 5-minute limit and never block a commit.

`bin/toli push` refuses when the repo declares a `pre-push` hook git would not run: the project's own pre-push check
would otherwise skip without a word, which is how pushes went out unverified before. `--no-hooks-ok` pushes anyway,
for the rare repo whose declared hook is meant to stay off on this machine. Other declared hooks that are not
installed only warn. A repo that declares no hooks gets no `hooks` line, item or warning.

`bin/toli push` also refuses a checkout a release train owns (T2232), since the project's pre-push hook may run its
full check there and hold the train for hours: one on a `release/*` branch (`refusing to push <p>: projects/<p> is on
release/<v>, a release train's branch; only the train pushes it (--release-train)`), or one a live jawan holds, by the
release catch-up's own check (a spawn run working in it, not one still queued, or a native subagent whose open task
records it as its workspace; never the pushing run itself, `TOLI_RUN_ID`, nor the task named with `--task`). A task
holds the clone only while its subagent works: the task is active, its subagent live, waiting on nothing (`task wait`)
with an agent still named (`task start <id> --agent none` clears it), and it has not finished: its harness reports its
end, or it writes its task report (`data/projects/<p>/reports/T<n>.md`, its brief's Record) after it was recorded. Only
one with neither signal holds on the grace minutes (`oversight.staleTaskMinutes`) from when it was recorded, or while
the lead session that recorded it runs. A record of the shared clone (same-branch or branch-per-task) holds it only
while the clone is on the branch it records (or on a detached HEAD): a jawan that switched the clone off that branch
(a train that recorded its release branch, then tagged and switched the clone back, and goes on with post-tag steps)
has handed it back (T4046).
A new jawan on the task (`task start <id> --agent <id>`) drops an earlier run's unpinned same-branch record whose
branch the clone has left, noting it on the task. A running `bin/toli push` holds its checkout the same way for its
whole run, gates and pre-push hook included, and so does a gate's runner (`bin/toli gate run`, a push's `--gate`) for
its own: each writes `state/checkout-holds/<pid>.json` (kind, pid, when the process started, project, checkout, the
branch it had checked out) before any hook or recipe starts and removes it when it ends, however it ends. The record
holds that checkout only while it is still on that branch (or on a detached HEAD), never another checkout of the
project. One whose process is gone (a killed push), or whose pid now names a process that started after it (the
system reused the pid), holds nothing and is removed when read. Two pushes of one checkout refuse each other and the
catch-up waits for either (T4675, T4680); a running gate never refuses a push, which may attach to it. Refused with
`refusing to push <p>: projects/<p> is held (<who> works in it); ...`. The train itself passes `--release-train`. This
covers every push toli makes, the catch-up jawan's included. toli keeps no separate train or tag lock.

## Data layout

    data/projects/<name>/
      notes.md        stack, commands, local stack, URLs, proof, delivery, gotchas; fed into every brief
      briefs/         each dispatched brief (T<n>.md, T<n>-verify.md, ...)
      reports/        scout and task reports (T<n>.md)
      runs/           jawan run outputs, and outputs of remote runs started before the one-lead-per-machine cutover
      decisions.md    held questions, their options, and the user's verbatim answers (appended by bin/toli task answer)

Cross-project files stay at the top of `data/`: the user's preferences (`preferences.md`), `learnings.md`, `jobs/`,
`inbox/`, `archive/`, toli-wide `reports/`, and `remote/` for old remote runs without a project. In code, every path
comes from `src/core/paths.ts` (`paths.projectNotes(p)`, `projectBriefsDir(p)`, `projectReportsDir(p)`,
`projectReport(p, id)`, `projectRunsDir(p)`, `projectDecisions(p)`).

`bin/toli project drop <name>` keeps both the clone and `data/projects/<name>/`; `--delete-clone` and `--delete-data`
remove them (irreversible; the lead confirms first).

## Moving data from the old layout

Installs from before this layout kept everything flat under `data/` (`notes/<name>.md`, `reports/T<n>.md`,
`remote/`, loose `briefs/`) and the user's preferences in a file named after the persona. One command moves it:

    bin/toli migrate --dry-run    print the plan; change nothing
    bin/toli migrate              apply it

- Notes move to `data/projects/<name>/notes.md`; task reports to the reports directory of the task's project (looked up
  in the backlog and the task archive); remote runs that name their project to its `runs/`; briefs to the `briefs/`
  of the project whose scheduled job uses them, else, for a task brief (`T10.md`), of the task's project (looked up
  like reports), else of the project the file name names (`myapp.md`, `myapp-review.md`). A name that fits several
  projects (`myapp-admin-x.md` with `myapp` and `myapp-admin`) stays.
- Everything else stays where it is and is listed as kept: toli-wide reports, reports and briefs of unknown tasks,
  project-less remote runs, briefs that name no project.
- The old persona-named preferences file (and its archive in `data/archive/`) moves to `data/preferences.md`
  (`data/archive/preferences.md`).
- Nothing is overwritten. A different file already at a destination is a conflict: the plan shows it and `migrate`
  refuses without moving anything. An identical copy is a duplicate, and the old copy is removed.
- Mentions of moved files in `config/jobs.json` prompts, `data/backlog.json` task notes, `data/preferences.md`,
  `data/learnings.md`, and project notes are rewritten to the new paths.
- Running it again finds nothing to move.

Back up first: `tar czf ~/toli-data-backup-$(date +%Y%m%d-%H%M).tgz data`.
