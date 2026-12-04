# Developing toli

This page is for changes to toli itself: where the work happens, the quality gate, formatters, hooks, CI and the file
layout. Cutting a release is in [releasing.md](releasing.md); installing and upgrading in [install.md](install.md).

## Branches: `develop` and `main`

Feature work lands on `develop`; `main` moves only at a release, when `just release` merges `develop` into it and
tags `vX.Y.Z` there ([releasing.md](releasing.md)). The installer and `bin/toli upgrade` use the tags, and the README
fetches `install.sh` from `main`, so users only ever see released code. A development checkout (the live one included)
stays on `develop`. Contributors branch from `develop` and open pull requests against it.

## Working on toli itself: in place, landed with `bin/toli commit`

Jawans edit toli in this checkout, on `develop`, many at once; there are no worktrees, temporary or otherwise
(they do not scale to many fast parallel agents). Each change lands as its own commit:

```sh
just check                                                   # format check, lint, typecheck, tests
bin/toli commit toli -m "Fix the digest's footer" -- src/records/digest.ts tests/digest.test.ts
bin/toli commit toli -m "Fix one hunk" --patch my.diff       # only the hunks in my.diff (--patch repeats)
bin/toli commit toli --patch T1.patch                         # a peer's git format-patch file: its message and author
bin/toli commit app -m "Merge feature" --merge feature        # a clean two-parent merge, nothing else named
bin/toli commit app -m "Merge feature" --merge feature -- Cargo.lock   # plus the lock file the clean merge left stale
bin/toli commit app -m "Merge feature" --merge feature --resolved -- src/a.rs   # conflicts resolved in the tree
bin/toli commit app -m "Merge feature" --merge feature --resolved -- src/a.rs Cargo.lock src/b.rs   # plus fixes to merged files
bin/toli commit app -m "Merge feature" --merge feature --resolved -- allow.txt   # a clean merge plus a fix it needs
```

`bin/toli commit` (all projects; `toli` means this checkout, on `develop`) never uses the shared index:

1. It reads the branch tip once and builds a private temporary index from it (`GIT_INDEX_FILE`), then stages only
   the named paths (deletions included) and the `--patch` hunks. Other jawans' staged or unstaged changes and a stale
   shared index cannot reach the commit.
2. It refuses, committing nothing, when the staged set: changes a path that was not named; holds a secret (gitleaks
   over the private index's change against the new commit's parent, which for `--from <base>` is the base and not the
   checkout's HEAD, so a file only the base holds is not scanned; with the staged `.gitleaks.toml`, and the staged
   copies of the configs its `[extend] path`
   chain names; a config that does not parse, an extend path that is absolute, leaves the repository, names the
   ignore file in any case or is not staged, and a chain that leaves gitleaks no rule are refused; only its exit 1
   means findings, any other failure refuses as an unscanned set; toli, not gitleaks, applies the staged
   `.gitleaksignore`, and only to reviewed text: a
   `<commit>:<file>:<rule>:<line>` entry when that commit holds exactly the found lines, a `<file>:<rule>:<line>`
   entry at that line when the file held exactly them in a commit (reachable from the parent or the merged commit)
   whose `.gitleaksignore` gained the entry as a whole line; another secret at an ignored place is refused, so a merge
   bringing an ignored sample key lands; on a merge, a finding a parent reachable from a remote-tracking ref, as last
   fetched, holds at the same path as the same lines is already on the remote and not refused, while one only an
   unpublished branch or the conflict resolution brings is); changes a file that holds a whole merge conflict (a
   start, separator and end marker of one length, in that order, as git writes them; see conflict markers below);
   stages a `Cargo.lock` or
   `bun.lock` that does not parse (merge markers, a TOML or JSONC error, a `[[package]]` the parser dropped; for a
   `Cargo.lock` also `cargo metadata --locked`, run in a copy of the staged tree, so the crates a merge adds count);
   or exactly undoes a hunk of one of the last 20 commits that touched
   those files, which is what a stale copy of a file looks like (`--allow-revert <sha>` when undoing that commit is
   the point). A pure insertion or removal counts only in the same place (the same lines border it), so adding back
   elsewhere a line a recent commit removed is not a revert. With `--merge` only the changes made on top of the merge
   result are checked: what the merged ref itself brings is never a revert, including the ref's own hunks a
   `--resolved` conflict keeps as they are.
3. It writes the commit with `git commit-tree` on the tip it read and moves the branch with
   `git update-ref <branch> <new> <old>`, which fails if another commit landed meanwhile. It then rebuilds everything
   once from the new tip; a second move is a refusal ("run the same commit again").
4. It points the shared index's entries for the committed files at the commit (so `git status` shows no phantom
   staged changes) and brings each `--patch`-changed file in the working tree to the commit when it still holds the
   version the commit replaced (the hunks never had to be in the working tree); a patched file that holds anything
   else (your own uncommitted edit) is left as it is and named in a warning. It also strips AI co-author trailers
   from the message. Before writing the commit it runs the
   project's `pre-commit` hook, then its `commit-msg` hook (`core.hooksPath` honoured, else `.git/hooks/`); a
   non-zero exit refuses the commit with the hook's output. There is no bypass flag. `pre-commit` runs on exactly the
   commit: its working tree is the private index's files written out to a temporary directory, made a linked
   repository of its own (a `.git` file pointing at a private git directory whose objects and refs are the
   checkout's, whose index is the private one and whose HEAD is the commit's parent: on the branch it lands on when
   that branch is at the parent, else detached there), so `git diff --cached` lists only the named paths, against the
   commit's own parent even with `--branch` or `--from` while the checkout is on another branch, and every file it
   reads is the committed version, even for a hook that `cd`s to the top level and unsets `GIT_DIR`, `GIT_WORK_TREE`
   and `GIT_INDEX_FILE`; other jawans' staged or half-edited files neither fail nor pass it. A tracked hook file runs
   as committed, and the checkout's ignored entries at any depth (`node_modules` of a nested package, a virtualenv,
   `target`) are linked in at the same paths so its tools resolve; a linked worktree with no `node_modules` of its own
   (a task worktree toli made) gets the main checkout's, `node_modules` only, never its build output. A hook that reformats or re-stages a file is
   refused, naming the files: run the formatter on them and commit again. `commit-msg` runs in the same staged tree
   as `pre-commit` (the same linked repository and HEAD), on a temporary message file, and a message it edits is
   committed as edited. Repeated `-m` values become separate paragraphs, as with `git commit`. Each hook may run 300 s by
   default; one still running then is stopped and the commit refused, naming the settings that give it longer: the
   project's `bin/toli project set <p> --hook-timeout <seconds>|none` (`none`: no limit; `default` clears it), else
   this machine's `capacity.commitHookTimeoutSeconds` in `config/machine.json` (seconds or `"none"`). A slow check
   (a pre-commit hook over a large catch-up merge) gets a longer limit or none, never a patched-out one.
   Toli finds every repository by its path, so `bin/toli` drops a `GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` or
   other repository-locating git variable inherited from the shell before any command runs, and `bin/toli commit` /
   `bin/toli push` warn once on stderr naming it. Every child process and worker thread toli's `src/` starts is given
   that cleaned environment explicitly, because Bun hands a spawn without an `env` option, and a Worker, the
   environment the process started with; the `spawn-env` guard in `just check` refuses a new spawn or Worker without
   one. Toli's own settings (the private index above, the hooks' `GIT_DIR`/`GIT_WORK_TREE`) are passed per call.
   Every Bun toli starts itself (the jawan supervisor, the gate runner, detached holders and keepers, the scheduled
   tick and lead service, one-off probes) runs with `--no-env-file`, through `bunArgv()` in `src/core/bun-argv.ts`:
   Bun otherwise loads the `.env` in its working directory, and everything it starts inherits it. The supervisor and
   the gate runner start in toli's root, so its `.env` (forge credentials) reached every jawan and gate recipe; toli
   reads the values it needs from that file itself (`src/forge/bitbucket.ts`). The `bun-env-file` guard refuses
   `process.execPath` in `src/` outside that helper, a scheduler `bunPath()` not passed to it, and a `bin/toli`
   launcher line that execs bun without the flag; `tests/bun-env-names.test.ts` runs the launcher, gate runner,
   supervisor and login-shell capture under each `NODE_ENV` with every `.env*` name planted.
5. `--merge <ref>` starts the private index from the clean merge of `<ref>` into the tip (`git merge-tree`, which
   touches no index or working tree), records `<ref>` as second parent, and runs every check
   above. It refuses a ref already merged, local changes or untracked files at paths the merge changes (other than
   the named ones of a `--resolved` merge), and on a clean merge without `--resolved` named paths the merge also
   changes (name them with `--resolved`, below, or commit the merge first), except a lock file: a clean merge can
   leave `Cargo.lock` or `bun.lock` stale (each side's text merges, the
   entries both sides need do not; say one side bumps the workspace version and the other adds a crate that inherits
   it), so a regenerated lock file, named after `--` (with or without `--resolved`) or fixed by a `--patch`, replaces
   the merged one, goes through the lock check like any staged lock, and lands in the merge commit, listed in a
   `Merge-amended:` trailer. When the bare merge's lock file fails the check, the refusal says to do that. A
   conflicted merge is refused, naming the conflicted paths and the merge-tree tree (`git show <tree>:<path>` shows
   each with conflict markers). Write the resolved files in the working tree, then run the same commit with
   `--resolved -- <conflicted paths>`: the named files replace the conflicted ones, every conflicted path must be
   named and free of conflict markers, and every check above runs on the result. A conflict marker is a line starting
   with 7 or more `<`, `|` (the diff3/zdiff3 base), `=` or `>`, then a space and label or the line's end. Git writes
   all four of one conflict with the same length: 7 by default, 8 for a conflict nested in another (ort merges a
   rename/rename or rename/add path's contents twice; every path of the rename is listed as conflicted), more under a
   `conflict-marker-size` attribute. So a `=` line counts only when the file also holds a `<` or `>` marker of its
   length, which keeps a Markdown or RST heading underlined with `=` from tripping it; `<`, `|` and `>` lines always
   count. Outside conflicted paths only a whole conflict (all of start, separator and end) is refused, since a lone
   marker-shaped line there is more likely content. A resolved merge may also change
   paths the merge changed cleanly, named after `--` (their working-tree files) or in a `--patch` applied on top of
   the merge result: an evil merge, for fixes the bare merge result needs (a refreshed `Cargo.lock`, lint fixes to
   files the ref added), landed in the one two-parent commit, since the bare merge alone may fail the pre-commit hook.
   A clean merge takes such fixes the same way, with `--resolved` and no conflicted paths (say it leaves an allowlist
   naming a file an earlier merge moved, which the pre-commit hook refuses): `--resolved -- <paths you fix>` and/or
   `--resolved --patch <file>`; `--resolved` on a clean merge that names no fix is refused. Every check
   above still runs. Such paths are listed in the commit's `Merge-amended: <path>` trailers and printed after the
   sha; review them with `git show --remerge-diff <sha> -- <path>`. A named path the merge changes cleanly whose
   working-tree file is still the branch tip's copy (the checkout has not seen the merge yet, so naming a folder or
   every path `git diff --name-only <ref>` lists picks those up) is no fix: the merge result is kept for it, and
   the commit prints it. Before the commit is written, `git merge-tree` runs again: the commit is refused, naming the
   paths, when its result differs, when the tree differs from it at a path that was not conflicted, named or patched,
   or when a path the merge changed cleanly ends at the branch tip's copy (a `--patch` putting it back, say; undo a
   merged change in a commit of its own). The secrets scan therefore reads the merged `.gitleaksignore`. After the
   branch moves it checks the merged files out into the shared index and working tree
   (`git restore --source=<commit> --staged --worktree`).
   A `git merge` already in progress in the checkout (MERGE_HEAD) lands the same way, with `--merge <its sha>` (or
   `--merge MERGE_HEAD`), plus `--resolved -- <conflicted paths>` when it had conflicts: the merge-tree result is the
   start, merged files not named must match it in both the working tree and the index, or the commit is refused,
   naming them (an edit `git diff` skips, behind assume-unchanged or skip-worktree, counts too: the working tree is
   hashed afresh); name a file to commit your edit of it, listed in a `Merge-amended:` trailer. A named file the merge
   changed cleanly that the working tree (which `git merge` set to the merge result) holds at the branch tip's copy is
   refused, naming it, rather than reset to the merge result: a merge commit does not undo a merged change, so check it
   out from the merge result and fix it on top, or undo the merged change in a commit of its own. After the branch moves
   `git merge --quit` ends the merge. Any other commit is
   refused while a merge is in progress, since
   it would record one parent and drop the merged one; so is an octopus merge. A project with a declared build check
   lands a merge, like any commit, only on a pass of that check on the merged files, and never on a tree it failed
   on ([projects.md](projects.md#build-check)): start the merge in the checkout (`git merge --no-commit <ref>`),
   resolve it, run `bin/toli project check <p>`, then commit with `--merge <ref>`.
6. `--branch <new> --from <base>` (a registered project's clone, never toli's own checkout) commits onto a new branch
   cut from `<base>` without touching the checkout: it stages the named paths on HEAD in a private index, takes their
   change against HEAD as a binary diff, applies it onto `<base>`'s tree (refusing, naming both, when it does not
   apply) and runs steps 1-2 and the hooks on that tree (their HEAD detached at `<base>`, so they see only this
   commit's change), the revert guard against `<base>`'s history; then
   `git update-ref refs/heads/<new> <commit> ""` creates the branch, failing when it already exists or appeared
   meanwhile. No step 4: HEAD, the branch the checkout is on, the shared index and the working tree stay as they are.

For toli, it then refreshes the installed runtime (below), so the live session runs the new commit from the next
`bin/toli` call. A `--merge` commit does not: the merged code has not passed `just check` in this checkout yet, so
the runtime stays on the previous commit and the commit says so. Run `just check` on the merge, then
`bin/toli self sync`.

### Landing a peer's patch: `--patch`, never `git am` or `git apply --3way`

A patch from another jawan or machine (a `--patch-out` file, a report's diff) lands with `bin/toli commit toli
--patch <file>`, after `sha256sum -c <file>.sha256` when it came with one. Never run `git am`, `git am --3way`,
`git apply --3way` or `git apply` without `--check` in this checkout: a three-way apply that conflicts writes
`<<<<<<<` markers into the shared working tree and unmerged entries into the shared index, and every other jawan's
`just check` fails on them until someone aborts (T4952). `--patch` applies the diff to the private index only: when
it does not apply on the branch tip, the commit is refused with the files it does not apply to and git's hunk
errors, and no file, index entry or ref changes; rebase the patch or ask its author for a fresh one. When it applies,
the usual checks run, and after the commit each patched file in the working tree is brought to the commit only if
it still held the version the patch replaced; a file carrying someone's uncommitted edit is left alone and named. A
`git format-patch` file given alone (no `-- <paths>`, no second `--patch`) also lands with its author and date, and
with its message unless `-m` gives one; a file holding several commits is refused, land each from its own file.

### On a release install: produce a patch, never commit

A machine installed from a release tag (`bin/toli version` prints the tag; HEAD is detached, no `develop`) is not a
development checkout: `bin/toli commit toli` refuses there, and a plain `git commit` or a local branch would move
the install. Edit the files in place, run `just check`, then export the change as a patch for the development
machine, which applies it on `develop`:

```sh
bin/toli commit toli -m "Fix the digest's footer" --patch-out data/outbox/T1.patch -- src/records/digest.ts tests/digest.test.ts
```

It runs steps 1 and 2 above on HEAD (private index, every check, the `commit-msg` hook), but writes nothing to the
checkout: no ref moves, the shared index, the working tree and the runtime stay as they are, and the commit's objects
live in a private temporary object directory (the checkout's own is read-only). The output is `git format-patch`
text at `<file>` and its checksum at `<file>.sha256` (`sha256sum` format); it prints both and the release commit the
patch is on. `--patch` hunks and `--allow-revert` work as usual; `--merge` is refused, since a patch is one commit.
Send the patch and its checksum to the development machine (`bin/toli delegate` or the task's report); there,
`sha256sum -c <file>.sha256 && bin/toli commit toli --patch <file>` on `develop` lands it with the original author,
date and message (above). This is a flag of the existing private-index commit code and not a local `develop` branch
or a plain `git commit` on the install, so the install moves only through `bin/toli upgrade`.

When `develop` has moved on and the patch no longer applies there, build it on `develop`'s tip instead:

```sh
bin/toli commit toli -m "Fix the digest's footer" --patch-out data/outbox/T1.patch --onto develop --fetch -- src/records/digest.ts
```

`--onto <ref>` builds the patch on that commit rather than HEAD. With `--fetch`, `<ref>` is a branch on origin,
fetched first into `refs/toli/<ref>`. A release install's remote fetches only its tag, so a plain
`git fetch origin develop` only writes FETCH_HEAD. `refs/toli/` is outside `refs/heads/`, so the install still has
no branch. The change is the named paths' working-tree change against HEAD, carried onto `<ref>`'s tree the way
`--from` carries it (step 6): every check, the revert guard (against `<ref>`'s history) and the hooks (HEAD detached
at `<ref>`) run on the commit built on `<ref>`. `--patch` hunks apply on `<ref>` as given. When a named file's change
does not apply on `<ref>`, the command is refused and names exactly those files; no patch is written. Port the change
by hand, or leave those files out. Without `--fetch`, `<ref>` is any commit the checkout already has, such as
`refs/toli/develop` from an earlier fetch. The printed `on:` line names the base sha and ref. `--onto` goes only with
`--patch-out`, and `--from` is still refused on toli's own checkout.

## The live session runs an installed runtime

The checkout you start `omp` in is live: Sardar's session, the extension's minute tick (`bin/toli job due`,
`bin/toli wake`), the OS ticker and the harness hooks all call its `bin/toli`. `bin/toli` is a small launcher: when
the checkout has an installed runtime, it runs that pinned snapshot of committed code instead of the working tree,
so a half-edited file (an export renamed in one file but not yet in its importer) never breaks the live session.

```sh
bin/toli self sync     # snapshot HEAD, prove it loads, then make it the runtime
bin/toli self status   # which code bin/toli runs: the runtime (current or behind HEAD) or the working tree
```

- A snapshot is `git archive` of one commit in `~/.toli/runtime/<checkout>-<hash>/<commit>/` (tracked files only, plus
  a link to the checkout's `node_modules` for toli's one runtime dependency, below). Its `.toli-runtime.json` names the
  checkout, so `config/`, `data/`, `state/`, `projects/` and `.omp/` stay where they are; `state/runtime` names the
  active snapshot.
- `self sync` runs the new snapshot once (`self status --json`, which loads every command module) and switches only
  when it loads and serves this checkout; otherwise it refuses with the error and the live session keeps the previous
  snapshot. The last three snapshots are kept, since running processes may still use the previous one.
- `bin/toli commit toli` (but a `--merge`, which waits for `just check` and then `bin/toli self sync`) and
  `bin/toli upgrade` refresh the runtime after they move HEAD; after a plain `git pull` or `bin/toli sync`, run
  `bin/toli self sync`. Deleting `state/runtime` goes back to running the working tree; `bin/toli doctor` warns when
  the runtime is behind HEAD or its snapshot is gone.
- `TOLI_DEV=1 bin/toli ...` runs the working tree, to try a change before it is committed. The tests set `TOLI_ROOT`,
  and `just verify`'s smoke runs set `TOLI_DEV=1`, so both always exercise the working tree.
- The launcher (`bin/toli`) imports nothing from `src/`, so a broken `src/` file cannot break it. The extension
  (`.omp/extensions/toli.ts`) is loaded once when `omp` starts; a change to it reaches the live session at the next
  `omp` start.

Why a snapshot and not a second clone pinned to a release (the R13 install): a second clone needs a release for
every change to reach Sardar and a way to share the private `config/`, `data/` and `state/`. A snapshot per commit
lands in seconds and keeps the private data where it is.

The extension tolerates a broken CLI anyway (no runtime installed and a bad edit, a bad pull): its tick reports the
failure once per distinct error, pointing to `bin/toli doctor`, keeps retrying quietly every minute, and recovers
silently once `bin/toli` works again (`src/harness/cli-health.ts`).

## Setup

Run `just setup` once per clone: `bun install`, points git at `.githooks/`, and lists any missing system tools
(shfmt, shellcheck, actionlint, just, gitleaks) with the install command for this machine: `brew install` on macOS,
`sudo apt install` (Debian/Ubuntu/WSL2) or `sudo dnf install` (Fedora) on Linux, or the tool's release page when the
distribution does not package it (actionlint and gitleaks on both). Format and lint steps that need a missing tool
fail with that hint instead of skipping.

## Runtime dependency

`src/` imports Bun and node built-ins, plus exactly one package: **`@noble/curves`** (MIT license, by Paul Miller;
audited), pinned to an exact version in `package.json` with `bun.lock` committed. It is used only for pairing peers
(CPace over ristretto255, `src/peer/cpace.ts`) and is loaded on demand by `src/peer/deps.ts`, so every other command
runs without `node_modules`. `install.sh` and `bin/toli upgrade` run `bun install --production --frozen-lockfile`,
the installed runtime links the checkout's `node_modules`, and pairing installs it itself when it is missing.
`bin/toli doctor` reports it (`peer-deps`). Never hand-write cryptography in toli; add an audited, pinned package.

## The gate: `just check`

| Command          | What it runs                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| `just fmt`       | Format everything in place (Biome, Prettier, Taplo, shfmt, `just --fmt`).                                     |
| `just fmt-check` | Report unformatted files.                                                                                     |
| `just lint`      | Biome lint rules, shellcheck, actionlint, the repo guards, and `scripts/useless-await.ts` (TS80007).          |
| `just typecheck` | `tsc --noEmit` over `src/`, `tests/`, `scripts/`, `.omp/extensions/`.                                         |
| `just test`      | `bun run test`: `bun test` with 60 s per test, set once in package.json's test script for `check` too.        |
| `just check`     | fmt-check, lint, typecheck, test: **passes before every commit to toli** (`bin/toli commit toli`).            |
| `just verify`    | check, then smoke runs: `bin/toli version`, `doctor`, `harness sync --check`, `setup status`, and an install. |
| `just guard`     | The hygiene guards over tracked files.                                                                        |
| `just release`   | Cut a tagged release ([releasing.md](releasing.md); `just publish` is the same recipe).                       |

Plain `just` lists the recipes; each wraps the matching `bun run` script. `.vscode/` recommends the matching editor
extensions with format-on-save.

`just check` is toli's own build check. toli's checkout is not a registered project, so `bin/toli commit toli` never
asks for a declared check and prints no warning; the projects toli works on each declare theirs
with `bin/toli project set <p> --check "<command>"`, and `bin/toli commit`, `push` and `pr create` refuse their work
until it passed on exactly those files ([projects.md](projects.md#build-check), `src/projects/project-check.ts`, run
through the per-tree gates of `src/forge/gate.ts`). Tests of that path declare a script as the check and break it
(`tests/project-check.test.ts`).

The guards (`scripts/guard/*.ts`) cover AI attribution, Bun's `--no-env-file` flag, CLI docs, stray `console.log`,
file size, focused tests, internal names (a client, a machine or a person never named in this public repository; see
[releasing.md](releasing.md#release-notes-are-generic)), Markdown links, whitespace, and Mermaid: every ` ```mermaid `
block in tracked Markdown must parse with the `mermaid`
version pinned in `package.json`, which is the one GitHub renders with (GitHub shows only a spinner for a block it
cannot parse). When GitHub moves to a new Mermaid, bump the pin to match.

## Heavy builds and dev apps

A heavy command (cargo, a test suite) runs under `bin/toli build-slot -- <command>`, which holds one of the machine's
heavy-build slots until the command ends ([fleet.md](fleet.md#heavy-build-slots)). A dev server or watcher never ends
after its build, so `build-slot` refuses it rather than guess when its build phase is over: `just dev`, `npm run dev`,
`vite`, `cargo watch`, any `--watch`, and the same behind `env`, `nice`, `npx` or `sh -c`
(`src/fleet/long-lived-command.ts`). Run the build step in the slot and the app outside it:

```sh
bin/toli build-slot -- just build   # holds a slot only while it compiles
just dev                            # the app, outside build-slot
```

A `cargo run` the app starts still goes through toli's cargo shim, which holds a slot for that cargo's whole run;
start the built binary itself (`target/debug/<app>`) to keep a long-lived Rust app out of the slots.

The command under `build-slot` gets its caller's environment plus toli's slot variables (`CARGO_BUILD_JOBS`,
`TOLI_BUILD_SLOT`, the rustc wrapper and shims), nothing more: `bin/toli` runs Bun with `--no-env-file`, so Bun never
loads the working folder's `.env` files into toli and on into the command.

## Tests on a loaded machine

`just check` runs beside jawans' builds and other test runs, often at a load of 20 or more. A test must pass there as
it does alone, checking the same behaviour:

- A test file whose tests run real processes (`bin/toli`, git, a stub ssh or cargo, a socket the client must time out
  on) sets its own limit with `setDefaultTimeout(...)` at the top, with a comment saying why: a direct
  `bun test <file>` otherwise gets Bun's 5 s default, which one process start under load can use up.
- Wait for the event, not for a guessed time: poll for what the processes report (`until` in
  `tests/build-slot-fixture.ts`), or count events (writes, retries) rather than milliseconds.
- A wall-clock bound on a stall (a peer that never answers, an ssh that hangs) applies to the time beyond the same run
  without the stall (`stallMs`, `tests/stall.ts`), so what the load adds to every bun start cancels out.
- A build-slot test on the real process table (`TOLI_PROCESS_TABLE: ""`) counts only builds below its own test
  process as outside the slots (`TOLI_OUTSIDE_BUILDS_UNDER`, set by `start` in `tests/build-slot-fixture.ts`): another
  test run's or a real build's compilers on the same machine would otherwise take its slots.

## Formatters

Every file type has one formatter, all at 4-space indentation, driven by `scripts/format.ts`:

| Files                           | Formatter (config)            | Lint         |
| ------------------------------- | ----------------------------- | ------------ |
| `.ts`, `.json`, `.jsonc`        | Biome (`biome.json`)          | `tsc`, Biome |
| `.md`, `.yml`, `.yaml`          | Prettier (`.prettierrc.json`) |              |
| `.toml`                         | Taplo (`.taplo.toml`)         |              |
| `.githooks/*`, `*.sh`, `*.bash` | shfmt (`.editorconfig`)       | shellcheck   |
| `Justfile`                      | `just --fmt`                  |              |
| `.github/workflows/*.yml`       | Prettier                      | actionlint   |

## Git hooks and CI

The hooks run for contributors committing with plain `git`, and `bin/toli commit` runs pre-commit and commit-msg on
its private index (above), where a reformatted file is a refusal rather than a re-stage; `just check` comes first.

- **pre-commit**: gitleaks over the staged changes, then `scripts/format.ts` formats the staged files of every type
  above and re-stages the ones it changed (so unstaged hunks in a reformatted file get committed too;
  `git stash push --keep-index` first for a partial commit), then the guards over the staged files.
- **commit-msg**: subject of at most 72 characters with no trailing period, a blank line before the body, no AI
  co-author or Generated-by trailers, and no internal names.
- **pre-push**: gitleaks over the pushed commits, then `bun run check`
  ([delivery.md](delivery.md#gates-long-checks-run-once-per-tree)): skipped when the pushed commit's tree already
  passed as a `bin/toli gate`; run as that gate (and recorded) when the checkout is exactly the pushed commit; otherwise
  run on the working tree as before, after listing up to 20 files that differ, and not recorded. The hook reads the
  proof only through `bin/toli gate check toli --sha <pushed sha> --recipe "bun run check"`, which exits 0 only for a
  record whose HMAC (keyed by this installation's owner-only `state/gate-key`) verifies for that tree, recipe and
  project. It never trusts `TOLI_GATE_*` variables or a record's `status` alone, so an edited, copied or invented
  record, or a gate key others can read, makes the hook run the full check.

CI (`.github/workflows/ci.yml`) runs on pushes and pull requests to `main` and `develop`, on `ubuntu-latest` and
`macos-latest`. Each runner installs the pinned, checksum-verified shfmt, shellcheck, actionlint, just, and gitleaks
(the `bin/toli commit` tests scan with it) for its OS and architecture, uses the Bun version in `.bun-version`, and
runs `just verify` (which is `just check` plus the
smoke runs). The Ubuntu runner also runs `bun test --coverage` (threshold in `bunfig.toml`) and a full-history
gitleaks scan.

Tests never touch the host's scheduler: `TOLI_DRY_RUN=1` is the sandbox default, `systemctl` is stubbed as "no user
session", `sudo` as one without cached credentials (`withSudo` gives a test one that runs its command), and
`TOLI_PLATFORM`, `TOLI_SCHEDULER`, `TOLI_LAUNCH_AGENTS_DIR`, `TOLI_LAUNCH_DAEMONS_DIR`, `TOLI_SYSTEMD_USER_DIR` and
`TOLI_PROC_DIR` select a platform, scheduler, unit directories and `/proc` fixtures on any host; the preload points
`TOLI_LAUNCH_DAEMONS_DIR` away from the host's `/Library/LaunchDaemons`.

Tests never touch this checkout's git repository either. The preload (`tests/setup.ts`, `tests/repo-guard.ts`) drops
every inherited `GIT_*` variable (a git hook exports `GIT_DIR`, so a run under `pre-push` once wrote its temp repos'
commits and tags into the real one), sets `GIT_CEILING_DIRECTORIES` to the OS temp dir and gives the run its own temp
`HOME`, before any test file loads. It also snapshots the real repository's refs and fails the run at the end when a
tag was created, moved or deleted, a branch deleted, or a branch gained a commit by the test author
(`test@example.com`); commits other agents land on `develop` meanwhile are not counted.

Tests leave nothing in the OS temp dir. Every temp dir a test needs comes from `tempDir(prefix)` in `tests/helpers.ts`
(`sandbox()` uses it), never `mkdtempSync`: its name is `toli-<prefix>-p<pid>-*`; one made while a test runs (its
`beforeEach` included) is removed when that test ends, any other (module level, `beforeAll`, or `scope: "run"` for a
template built once and copied into later tests) when the run ends, a `process.exit` in a test, SIGINT, SIGTERM or
SIGHUP included; then every dir the run made is removed again, as a process a test left running (a tick's background
fleet check) may have written one back. Removal is best effort: a read-only dir is made writable first. A run killed
outright, or a process still writing after the run, leaves its dirs to the next run, whose preload removes every
`toli-*-p<pid>-*` dir whose process is gone. `tests/temp-cleanup.test.ts` runs a sample of the suite and each of those
endings as its own `bun test` with a private `TMPDIR` and checks none is left (T2150).

## File layout

Tracked (shared by all machines):

    bin/toli                     CLI launcher: runs the installed runtime when there is one, else src/main.ts
    bin/shims/cargo              cargo shim first on jawans' PATH: heavy cargo commands wait for a build slot
    src/main.ts                  the command router: maps each `bin/toli` command to its area
    src/core/                    shared plumbing: args, config, paths, persona, git, cron, util (output, errors,
                                 JSON files, locks, processes)
    src/records/                 toli's own records: backlog, needs, digest, memory, inbox, acks, wake, migrate, prune
    src/jobs/                    scheduled jobs: jobs, schedule (OS ticker), os-scheduler (systemd --user, crontab:
                                 choice and primitives shared with helpers), launchd (user agents, LaunchDaemons) and
                                 launchd-plist, tick
    src/jawans/                  `bin/toli spawn` on any harness: spawn, supervise, runs
    src/harness/                 agent harnesses: headless commands, hooks, sync of generated files, lead guard,
                                 guidance, live session, CLI health for the extension
    src/projects/                project registry, link, list, set, setup, drop, the declared build check, workspace
                                 strategy and worktrees, safe commit
    src/forge/                   forges, push and PR/MR: GitHub/GitLab CLIs, Bitbucket API
    src/fleet/                   machines: fleet status, resources, pick, heavy-build slots
    src/helpers/                 helper registry, local helpers, OS units
    src/setup/                   setup checklist and notice, doctor
    src/release/                 versions and CHANGELOG (release), upgrade, update check, installed runtime (runtime)
    AGENTS.md                    Sardar's role and rules for omp
    .omp/extensions/toli.ts      session tracking, background job hand-off, result delivery into the chat
    .omp/skills/toli-*/          Sardar skills (dispatch, projects, deliver, scout, ...)
    .omp/commands/*.md           slash commands
    docs/brief-template.md       template for every jawan brief
    docs/verify-brief-template.md  template for the independent verifier jawan on ship work
    tests/                       bun tests (temp TOLI_ROOT, stubbed ssh/omp/crontab)
    scripts/guard.ts, guard/     hygiene guards; file-size-exceptions.txt ratchets oversized files
    scripts/format.ts            runs every formatter and file-type linter (write, check, lint, tools)
    scripts/useless-await.ts     fails on TS80007 (`await` on a non-promise), which tsc --noEmit never reports
    docs/*.md                    focused guides
    .githooks/                   pre-commit, commit-msg, pre-push
    .github/workflows/ci.yml     CI: just verify on Ubuntu and macOS, coverage, gitleaks
    biome.json, .gitleaks.toml   formatter/linter and secrets-scan config
    .prettierrc.json, .taplo.toml, .editorconfig, .gitattributes, .bun-version, .vscode/   formatting and editor setup

The private, per-machine files (`projects/`, `config/`, `data/`, `state/`, `local/`, `logs/`) are gitignored; the
installed runtime's snapshots live outside the checkout, in `~/.toli/runtime/`.
