---
name: toli-afk
description: Keep working through the queued backlog while the user is away, park anything that needs them, and give one batched report when they return. Use for /afk, /afk off, when the user says they are stepping away or going offline, or on any message from the user while state/afk exists.
---

# Away mode (/afk)

## Going away (`/afk`)

1. Set the flag from the repo root, with the start time in it (away replaces quiet mode; remove its flag):

        date -u +%Y-%m-%dT%H:%M:%SZ > state/afk && rm -f state/quiet

2. Reply in one line: "Ji <user>, I'll keep working through the queue and have one report ready when you're back."

## While away

Work the backlog under the normal rules; being away never loosens them, and Sardar still does no work itself.

    bin/toli task list --json --status queued

- Send the queued tasks out through `skill://toli-dispatch` (ship or scout as recorded), independent tasks together
  in one batched spawn here, and spread across the fleet by delegating to the shortest-queue machines
  (`bin/toli fleet queues`, `bin/toli delegate ... --for T<n>`). A `queue:` wake (this queue much longer than
  another's, or another Sardar asking for work) means delegate queued tasks to the machine it names. Delegated
  results and holds arrive as wakes and go into the report like local ones. Verifier jawans land ship work as usual.
- Delivery is commit-on-the-working-branch only (the project's fixed branch when it has one). No branches, branch
  switches, pushes, merges, PRs, releases, or no-mistakes runs, even if the project mode prefers them; those need
  the user's word for the specific change.
- Local stacks: only the declared commands (`skill://toli-stacks`), and only when a queued task's evidence needs
  them. Stop what you started before the report.
- Anything needing the user (an ambiguous spec, a design choice, a destructive or security-sensitive step, gaps after
  two fix rounds) becomes:

        bin/toli task hold <id> --question "<one crisp question>" \
            --option "<choice> => <what happens then>" --option "<choice> => <what happens then>" \
            --recommend <n> --blocks "<what waits on it>"

    Then move on to the next task. Never guess on their behalf.

- Scheduled jobs run in the background as usual (`skill://toli-schedule`) and never skip because the user is away;
  their results arrive as `[toli wake]` messages and wait for the report.
- Oversight never pauses: the tick posts every active task whose run ended with nobody re-dispatching it, and the
  hourly `bin/toli fleet check --wake` names idle machines with queued work for their clones. On such a wake, or on
  an `answer recorded for T<n>` wake, dispatch every task it names in the same turn (spread over the idle machines),
  putting any recorded answer in the brief. A ship task that stopped waiting on an answer is re-dispatched once the
  answer exists; never leave it `active` with no live run.
- Nothing needs writing down along the way: jawans record their own outcomes (`task done` with commit or report,
  `task hold` with the question), so nothing is lost if the session ends.
- When the queue is empty, no task is active without a live run, and no jawans are running, stop. Do not invent
  work.

## Coming back

The user is back on any message from them, or `/afk off`.

1. Read the start time from `state/afk`, then remove the flag:

        rm state/afk

2. Give one batched report from `bin/toli task list --json` (tasks whose `updatedAt` is after the start time) and
   `bin/toli digest` (job results, inbox), outcome first:

        Ji <user>, welcome back. While you were away:
        Done: <n> tasks - <task, project, commit or report>, one line each.
        Needs your answer: <n> - one numbered line each from `bin/toli needs`: task, question, options, your pick.
        Still running: <n>.
        Not started: <n>.
        Job results: <one line each, if any>.

3. Ask the Needs-you questions together in that one report by pasting `bin/toli needs --table` output; never list
   holds as bare ids (`skill://toli-ahoy`). Record each reply verbatim with `bin/toli task answer Q<n>` and dispatch
   the unblocked task at once.
4. Then handle whatever their message asked for.
