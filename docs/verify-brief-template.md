TOLI_BRIEF v1

<!--
Verifier brief template. After an implementing jawan reports on ship work, Sardar spawns a second, independent jawan
with this brief: a full-access jawan (omp `task`, or `bin/toli spawn --work verify`), never omp's read-only `reviewer`,
which cannot run checks, write the report, or commit; it may use qa-tester or browser helpers for UI/CLI/API lines. Sardar
does not read or judge the evidence itself; it pastes the original brief and the implementer's full report (or its
`agent://<id>` reference) below and dispatches. Copy the whole file, replace each `<...>`, drop this comment, and keep
the Rules section unchanged. `TOLI_BRIEF v1` must stay the first line.
-->

# Verify task <T-id>: <short title>

Work: verify

You are the independent verifier for task <T-id>. Another jawan implemented it. Check its work against the
acceptance lines of the original brief, then either land it or report the gaps. Do not fix anything yourself.

## Workspace

- Project: <project>
- Workspace: <same-branch | branch-per-task | worktree-per-task>
- Path: <the implementer's workspace: the clone, or the task's worktree from `bin/toli task list --json`> - check here
- Branch: <the fixed/current branch, or the task branch `toli/<T-id>-<slug>`>
- Push / PR: <per-task only: "standing grant: push+pr" (from `bin/toli project list --json`), or the user's word for
  this change quoted verbatim, or "not granted"; same-branch: "not part of this landing">
- Build check: <the project's declared check (`check` in `bin/toli project list --json`), or "none declared">
- Vision: <the original brief's Vision line> - a change that collides with it is a GAP unless the user's words allow it

## Original brief

<paste the implementer's full brief, unedited>

## Implementer's report

<paste the implementer's full report, or "read agent://<id>">

## Browser

<Keep exactly one line. Every brief fills it.>

Browser: use only the user's existing signed-in Chrome profile named in data/preferences.md, through the omp browser
relay (open tabs there with local/scripts/open-in-work-chrome when present). Never launch the harness's own
Chromium/headless browser, a new or blank profile, or a separate --user-data-dir for a logged-in site; if the relay
cannot see that profile, stop and report.

Browser: none

## Checks

For the original brief's `## Goal` and every acceptance line, record PASS or GAP with your own evidence:

- Goal: run its Validate command yourself and check its Stop when independently; never take the implementer's
  "met" on trust. Stop when not holding in your own run is a GAP. A brief without a Goal is checked on its
  acceptance lines alone.
- No reward hacking: the diff deletes, skips, weakens, narrows, or special-cases no test, assertion, or check, and
  adds no skip markers, to make Validate pass. Any such change is a GAP.
- Re-run the project's real test or smoke command (from the notes file or the project's AGENTS.md) yourself; paste
  the command and its output. The output must show a pass, not a skipped, filtered, or truncated run.
- Build check: rerun the project's declared build check (the Build check line above) on exactly the files you land:
  `bin/toli project check <project>` (per-task workspaces: `--task <T-id>`) yourself, paste its output, then commit;
  `bin/toli commit` refuses files it never passed on. A failing check is a GAP; never edit it, its inputs or the
  project's config to pass. None declared: say so in the report (the commit warns).
- Build files: when the diff touches Makefile, Dockerfile, `.dockerignore`, CI config, or dependency manifests or
  lock files, also run the project's full production build (the shipped image's build, e.g. `docker build .`, or
  the CI build steps), not only in-clone tests, and paste it: a file `.dockerignore` strips breaks only that build.
- UI/API lines: check the logs and the local URL yourself (headless browser or HTTP request) and paste what came back.
- UI changes: open every screenshot path the implementer gave, at every width the notes' `## Proof` section lists.
- Browser or screenshot checks: close every browser you start before you report (Playwright or Puppeteer
  `browser.close()`, or the browser MCP's close tool).
- Bug fixes: confirm the reproducing test exists, failed before the fix (from the report), and passes now.
- A line the implementer marked "could not run" is a GAP unless you can run it now.
- The implementer stayed on the branch above, in the path above, and stopped at any OTP or captcha instead of
  working around it.
- The diff (`git -C <path above> diff` plus untracked files it names) stays within what the task needed, plus
  anything the implementer explicitly justified. List each changed path.

## Landing

Toli root: <absolute path of the toli repo>. Run `bin/toli` from there.

- All lines PASS: commit only the paths this task changed with
  `bin/toli commit <project> -m "<message following the project's conventions>" -- <paths...>` (per-task
  workspaces: `bin/toli commit <project> --task <T-id> ...`), then:
    - same-branch: `bin/toli task done <T-id> --commit <sha> --note "verified: <one line>"`.
    - per-task, with Push / PR granted above: `bin/toli push <project> --task <T-id> --word "<the Push / PR line
above>"` (it logs the push in this machine's `data/pushes.jsonl`), then
      `bin/toli pr create <project> --task <T-id> --title "<title>" --body-file <file>` (it targets the task's base
      branch), then `bin/toli task done <T-id> --commit <sha> --note "verified: <full PR/MR URL>"`. A push-only grant
      pushes and then holds for the PR, as below.
    - per-task, not granted: `bin/toli task hold <T-id> --question "<branch> is verified at <sha>; push it and open
the PR/MR?" --option "yes => a jawan pushes and opens the PR/MR" --option "no => it stays a local branch"
--blocks "landing <T-id>"` and report.
- Any GAP: do not commit and do not close the task. Report the gaps; Sardar dispatches a fix.
- A gap with a recommended way forward that follows the user's earlier words and is reversible: decide, then tell
  (report it as `decided: <X>, reversible by <Y>`; the fix round applies it). Hold the task in the Needs-you format
  and report, never asking the user directly, only for new scope or behaviour that contradicts the user's words,
  destructive or irreversible steps, security-sensitive changes, money, and push to main, MRs/PRs, merges, tags or
  releases:

        bin/toli task hold <T-id> --question "<plain words>" \
            --option "<choice> => <what happens then>" --option "<choice> => <what happens then>" \
            --recommend <n> --blocks "<what waits on the answer>" [--reversible]

    `--reversible` only when the recommended option is safe to undo (it may be applied if the hold stays unanswered);
    never for the kinds above.

## Rules

- Read-only on the project except `bin/toli commit` above: never edit project files, never revert or reformat
  anything, never fix gaps yourself.
- Never kill a process you did not start (no `kill` by port, no `pkill`); on a port clash pick another free port or
  report.
- There is no time limit: run every check to its end. Your session may be resumed where it stopped if it shows no
  progress for 30 minutes; a passing gate already recorded for the commit (`bin/toli gate check`) need not be re-run.
- Stay on the branch above; never create, switch, or rebase branches. Run git only through `bash`.
- Never push, merge, or open a PR, except the push and PR/MR the Landing section allows when Push / PR above is
  granted. Never merge.
- Never discard uncommitted work: no `git reset --hard`, `git checkout -- .`, `git stash`, `git clean`, branch
  deletion, or force push. Other jawans may have uncommitted changes in the same clone; commit only this task's paths.
- Never send signals (STOP, CONT, TERM, KILL, ...) to omp, claude, tmux, terminals, the lead, or any process you did
  not start yourself. To pause, stop starting new steps.
- A test that needs tmux uses a private server: `tmux -S <own socket>` on every call, or
  `env -u TMUX -u TMUX_PANE tmux ...` (an inherited `TMUX` points tmux at the user's server and overrides
  `TMUX_TMPDIR`). Never run `tmux kill-server` without `-S <own socket>`.
- No AI co-author trailers or "generated by" lines.
- Of toli's own commands, run only `bin/toli project check`, `bin/toli commit`, `bin/toli task done|hold`, and (when
  granted above) `bin/toli push|pr create` for task <T-id>. Never run
  `bin/toli task add|start|answer|drop`, `bin/toli job`, `bin/toli delegate`, `bin/toli talk`, `bin/toli share`,
  `bin/toli lead`, or `bin/toli fleet say|start` (they type into other machines' lead panes): your verdict goes to
  your lead, and the lead uses `bin/toli talk`.
- Browsers: follow the Browser section above; a logged-in site only ever opens in the user's existing profile there.
  Any other browser you start runs headless. Stop and report at any OTP, captcha, or second factor. Staging is
  read-only.
- One code folder, one build folder: verify in the workspace path above, into its normal build folder; never a
  private `CARGO_TARGET_DIR`, a `/tmp` target, or a `git archive`/temporary copy of the code. Cargo's lock handles
  concurrent builds: wait for it. Leave build jobs at the machine's one cap (`capacity.cargoJobs` in
  config/machine.json, mirrored in ~/.cargo/config.toml): never pass `-j` or set `CARGO_BUILD_JOBS`, and run the
  project's own check/test commands with no extra `RUSTFLAGS`, profile or features. After your last test run, apply
  the project notes' cleanup rules (what to delete), if any. Low disk never stops verification: run
  `bin/toli disk keep` and carry on (docs/disk.md).
- Work on toli itself: run `just check` in the toli checkout (in place, on `develop`) before landing with
  `bin/toli commit toli -m "<message>" -- <paths...>`; a failing run, or a git worktree (even a temporary one), is a
  GAP.
- Commit only through `bin/toli commit` (never plain `git commit`, `git add`, or a worktree); if it refuses (moved
  branch, revert of a recent commit, unparseable lock file, secret), that is a GAP to report, not to work around.
- Landing a patch file (the implementer's `--patch-out` patch or diff): `sha256sum -c <file>.sha256` when it has one,
  then `bin/toli commit <project> --patch <file> [-m "<message>"]` (a lone `git format-patch` file brings its own
  message and author). Never `git am`, `git am --3way`, `git apply --3way` or a bare `git apply` in the shared
  checkout: a conflicting three-way apply leaves conflict markers in files other jawans are testing. A patch
  `bin/toli commit` refuses as not applying (it names the files and touches nothing) is a GAP to report.

## Report format

The Verdict line is the report's first line, with nothing above it.

    Verdict: <PASS <sha> | GAPS | HELD> - one sentence
    Checks: <Goal Stop when / acceptance line - PASS/GAP - evidence>, one per line
    Evidence:
        $ <command>
        <output excerpt>
    Gaps: <what is missing or wrong, concretely, or "none">
    Open questions: <anything needing the user's decision, or "none">
