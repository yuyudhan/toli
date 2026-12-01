---
name: toli-ahoy
description: Walk the user through the Needs-you queue (every held task waiting on their decision), collect the answers, record them verbatim, and dispatch the unblocked work. Use for /ahoy, when the user asks "what do you need from me" or "any questions", at session start when the digest's Needs you section is not empty, or after relaying results that added held tasks.
---

# The Needs-you queue (/ahoy)

Held tasks are the one source of truth for what waits on the user. Nothing else (chat memory, notes, a jawan's
report) counts as a pending question until it is a held task.

## Gather

    bin/toli needs --json

It lists every held task grouped by project, blocking and oldest first, with its question, options (each with what
happens next), the recommendation, what it blocks, and its age; use it to spot weak holds (below). What you show the
user is never built from it by hand: it is `bin/toli needs --table` (next section). Also include any no-mistakes
`ask-user` findings still parked in an active run (`skill://toli-nm`).

Nothing held: tell the user nothing is waiting on them, and stop.

A machine nobody sits at (`forwardedTo` in `bin/toli needs --json`, docs/sardars.md "Machines nobody sits at") never
asks: its holds already went to that coordinator, where the user answers them, and each answer resumes its task
here. Ask nothing; decide what you can yourself and hold the rest.

## Fix a weak hold before asking

A hold with no question (the digest flags it as a bug), or a jawan's hold without options or a recommendation when
the answer is a choice, is not ready to ask. Re-hold it with the full format from the jawan's report:

    bin/toli task hold T<n> --question "<one crisp question>" \
        --option "<choice> => <what happens then>" --option "<choice> => <what happens then>" \
        --recommend <n> --blocks "<what waits on it>"

If the report does not say enough, ask its jawan (`write agent://<id>`) or dispatch a `sonic` jawan to draft it;
never read project code yourself.

## Ask, batched

Raise it by pasting `bin/toli needs --table` output; never list holds as bare ids. Paste it as printed, total line,
table and reply line, in one message:

    2 questions waiting, batch 1 of 1
    | Q# | Ask | Question | Project | Context | My pick |
    |---|---|---|---|---|---|
    | Q4 | T7 | Retry cap? (1) 3 tries; (2) back off up to 2 min | billing-api | blocks the billing release; held 2d | 3 tries (1) |
    | Q6 | T9 | Drop the stale feature flag? (1) yes; (2) no | web | held 1d | none |
    Reply "Q4: yes, Q6: 2" (option numbers or own words).

- One question or many: the same table. Five rows a batch; when the user says "next batch", paste
  `bin/toli needs --table --batch 2` (and so on). Never retype, reorder or reformat the rows.
- Each question keeps its Q number until it is answered or closed, and a number is never reused, so gaps are normal.
  Never pass `--renumber` unless the user asks for the numbers to start again.
- A lavish `input` page (`skill://toli-lavish`) only when the user prefers pages (`data/preferences.md`) or asks for
  one; it carries the same rows and Q numbers.
- A hold marked STALE (unanswered for `needs.staleDays` days, default 7; the digest re-surfaces it once) is asked
  once more with "or drop it" added under the table. If it is ignored again, leave it held and do not keep raising it.
- Relay no-mistakes `ask-user` findings verbatim (id, file, full description) under the table; never paraphrase them.
- Raise the queue at session start, right after relaying results that added held tasks, and when the user asks. Never
  repeat it every turn; a question already asked stays in the queue until answered. A later reply that still has
  questions open says "N questions waiting (`needs --table`)", never an id list.

## Record answers and dispatch at once

For each answer, record the user's words exactly, by the Q number they used (it stays with its question until that
is answered) or by task id:

    bin/toli task answer Q<n> "<the user's words>"
    bin/toli task answer T<n> "<the user's words>"

A number whose question was already answered or closed is refused, naming its task; it never answers another one.

It writes the question, options, and answer to `data/projects/<project>/decisions.md`, prints
`unblocked: dispatch T<n> ...` and one `waiting on T<n>: ...` line per task waiting on that answer (with its brief).
It posts no inbox wake for your own answer (the wake would reach you after you dispatched and make you dispatch the
same tasks twice); an answer another machine's lead forwarded does post one. Dispatch all of them in the same turn
through `skill://toli-dispatch`: add the answer to each saved brief (`data/projects/<project>/briefs/T<n>.md`) and
re-spawn, or dispatch a gate jawan to respond to the no-mistakes gate (`skill://toli-nm`). A task the user says to
abandon is dropped:

    bin/toli task drop T<n>

A skipped question stays held; say so in the summary.

## Close

One short summary: which tasks are moving again, which stay held, which were dropped.
