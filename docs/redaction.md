# Secret redaction

A jawan that lists an account file or an API config with `jq`, or reads a `.env`, prints passwords and keys. Left alone
they land in the run log, the report tail the lead is woken with, an inbox item and omp's session log, and from there
in every later prompt that quotes them. toli masks secret-shaped values where it captures output, before the write:
each one becomes `<redacted:rule>`, named for the rule that found it, and everything around it stays.

```text
[{"user": "ana", "password": "<redacted:secret-field>", "api_key": "<redacted:secret-field>"}]
Authorization: Bearer <redacted:authorization-header>
postgres://app:<redacted:url-credentials>@db.internal:5432/main
```

## Where it applies

| Where jawan output is kept or forwarded                                                 | How it is masked                                                                                                                        |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `bin/toli spawn` runs: stdout and stderr into `output.log` (src/jawans/attempt.ts)      | the harness runs under `src/jawans/redact-run.ts`, which masks its pipes into the log                                                   |
| `bin/toli exec` (a delegated prompt): the log and the output the caller gets            | `runTee` (src/core/util.ts) masks both                                                                                                  |
| The finished run's report tail and the adopted-run tail (`outcomeMessage`)              | masked again when built, which also covers a log written before this existed                                                            |
| Inbox items, `inbox add`, peer deliveries, `talk` words, delegation reports             | `addInboxItem`, `inbox add` and `talk` mask the text; a delegation report masks its report file                                         |
| omp's session log: an output tool's `content` and `details` (the tools are named below) | the `tool_result` hook, loaded from `.omp/extensions/toli.ts` or, for a jawan in another folder, `-e` (src/harness/redact-extension.ts) |

The harness's own stdout and stderr still reach nothing but the log: toli never forwards them to a terminal. Exit
codes and signals are the harness's own: the runner ends with the same code, or re-raises the same signal once the
output is flushed. A run keeps going if its supervisor dies, as before: the runner, not the supervisor, is the
harness's parent.

## What it masks

Fixed rules (src/jawans/redact-rules.ts; 36 entries under 28 names), each named: `private-key` (a PEM block, `BEGIN`
through `END`), `authorization-header` (`Authorization: Bearer|Basic|Digest|Token <value>`), `bearer-token`,
`cookie-header`, `aws-access-key-id`, `github-token`, `gitlab-token`, `slack-token`, `slack-webhook` (the secret path of
a `hooks.slack.com` URL), `discord-webhook`, `stripe-key`, `google-api-key`, `jwt`, `npm-token`, `atlassian-token`
(Atlassian API tokens, `ATATT...`), `sendgrid-key`, `huggingface-token`, `llm-api-key` (`sk-...`), `freshdesk-api-key`
(`fwapi_<letters and digits>_<digits>_<hex>`, and the classic key as the user of `curl -u <key>:X`), `azure-key`
(`AccountKey=`, `SharedAccessKey=` and the `sig=` of a SAS URL), `url-credentials` (the password in
`scheme://user:password@host`), `cli-secret-flag` (`--password <value>`), the command-line shapes `curl-user`
(`curl -u user:password`), `mysql-password` (`mysql -pSECRET`, with no space), `docker-login` (`docker login -p <value>`
and `echo <value> | docker login --password-stdin`), `keychain-password` (the `-w <value>` of `security
add-generic-password` or `add-internet-password`; a bare `-w`, which prompts, is left alone) and `netrc-password`
(`login <user> password <value>`, or a `password <value>` line), and `secret-field`: the value of a JSON, YAML, env or
code field whose key ends in `password`,
`passwd`, `passphrase`, `pass`, `pwd`, `secret`, `secret_key` (also `secretKey`, `DJANGO_SECRET_KEY`), `signing_key`,
`token`, `api_key`, `access_key`, `private_key`, `credential`, `authorization`, `cookie`, or is `auth` (any case, `_` or
`-`; the key stays). A quoted value of four or more characters is masked. An unquoted value is masked when it is eight or
more characters with a digit, or long base64, or (for the keys above except `pass`, `pwd` and `auth`) a plain run of
letters that closes the field (`password: hunterhunter`: the end of the line, a comma, a bracket or a quote). An unquoted
value may hold `#` and `$` (`token=Hx7#kQ2$vLp9zR4m` is masked whole). `auth` is too common a word, so its value must
look random (a digit or a symbol); `pass` and `pwd` never take a value with no digit.

It never masks a placeholder (`${API_KEY}`, `<your key>`, `true`, `null`), a short ordinary word, a code identifier
(`getToken`, `API_KEY_NAME`, `credentials.token`, `nextToken(stream)`), a status word (`token: expired`), a path
(`PWD=/home/ana`), or a key that only contains one of those words (`tokenizer`, `password_hash`, `bypass`, `oauth`,
`author`). A token counter keeps its number: `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `max_tokens`,
`total_tokens` and the like (a key ending in a counter name plus `tokens`) are not credentials, however many digits
they hold. Ordinary output (code, diffs, test logs, prose like `the password field is required`, JSON with other keys)
comes through byte for byte, including bytes that are not UTF-8: toli's own logs and this repository's `git log -p`
come through unchanged except for test-fixture literals that look exactly like credentials. Masking twice changes
nothing. Several MB of log text take well under a second.

Two kinds of exact values are masked wherever they appear, as `file-value` and `env-value`: the values in the files
under the machine's secrets dir (`~/.config/toli-secrets/`, or the dirs `secretsDirs` names), and the credential-named
values of toli's own root `.env*` files. A secrets file also holds role names, emails and staging URLs that appear
thousands of times in ordinary logs, so only a value that looks like a secret becomes an exact value
(src/jawans/secret-shape.ts, the same test for both kinds):

- at least 12 characters, one line, not a placeholder or a boolean;
- not an email, a path, a host name, a UUID, an ISO date or timestamp, or a URL without credentials (a URL with
  `user:password@` counts);
- not made only of ordinary words, joined or not by `-`, `_`, `.` or a space (`staging-readonly-role`,
  `readOnlyRoleName`);
- and either three of the four character classes (lower case, upper case, digit, symbol) or, for two classes, at least
  20 characters with Shannon entropy of 3.5 bits per character or more (a hex or base64 token).

A value that fails the test is left readable everywhere. A secret it wrongly skips (a short password, a passphrase of
words) is still caught by the key-name rules when it sits beside its key; add it to `config/redact.json` as a rule if
it must be masked bare. A secrets folder or file that cannot be read is skipped, and `bin/toli doctor` names it.

## Machine-local config

`config/redact.json` is optional (gitignored with the rest of `config/`); a missing file changes nothing, a malformed
one or rule is skipped with a note on stderr.

```json
{
    "rules": [{ "name": "ticket-key", "pattern": "\\bINT-\\d{6}\\b", "flags": "i", "group": 0 }],
    "secretsDirs": ["~/.config/toli-secrets"],
    "toolResults": true
}
```

`rules` add named regexes (flags `i`, `m`, `s`; `group` is the capture group masked, 0 the whole match; the name is
`[a-z0-9-]`); `secretsDirs` replaces the default dir; `toolResults: false` turns off the omp hook.

## Streams

Output is masked as it arrives. An incomplete trailing line is held until its end arrives (or the stream ends), so a
secret split across two writes is seen whole, and a private key block is held from its `BEGIN` line until its `END`.
The cost is that the last partial line of a run appears in the log when the line ends or the run does.

## omp's session log

omp has a supported `tool_result` hook, and toli uses it: a tool's output is masked before omp records it. Masked are
the tools that print what a jawan found rather than a file it is about to edit: a command's output (`bash`, `eval`,
`debug`, `ssh`), a background job's or worker session's output relayed later (`wait`, `vibe_spawn`, `vibe_send`,
`vibe_wait`, `vibe_kill`, `vibe_list`), a search's matching lines (`grep`, `ast_grep`, so a secret scan's hits reach
the transcript as `<redacted:rule>`) and a subagent's report (`task`). Every string of such a result is masked: the text
of its `content` and every string value anywhere inside its `details` (keys stay), where omp keeps more than the model
sees, such as bash's script trace with the lines of each file a command sourced. Image data is left alone. A result
with nothing to mask is not copied or patched, and a masked value is never masked again. A file `read` is left alone,
because an edit built on a masked read would write the mask into the file. omp discovers `.omp/extensions/toli.ts`,
which carries the hook, only when it starts in toli's own folder (the lead, `bin/toli exec`, scheduled jobs and the
jawans of toli's own tasks). A jawan working in
another project's folder does not discover it, so `bin/toli spawn` passes it `-e <toli>/src/harness/redact-extension.ts`
(omp's documented `--extension` flag): an extension that registers the same hook and nothing else. This is the smaller
fix: the log is masked as it is written, nothing is rewritten afterwards, and no copy of the secret is kept. The other
option, running `scrub` over a run's session dir when the run ends, would rewrite files on the run's own initiative and
leave a backup holding the secrets beside every log, so it is not done. toli never patches omp.

omp also writes the full output of every `bash` and `eval` call to files in its session dir (`N.bash.log`,
`N.eval.log`, `local/N.log`) before the hook runs. The hook cannot reach them; only `bin/toli scrub --apply` masks them
(below).

## What it does not cover

- **Secrets a jawan writes to a file itself** (a report, a note, a script, a commit).
- **Bare values with no key name beside them**: a password on a line of its own (`jq -r .password`), a prefix-less key
  with nothing naming it, a password in prose, a value without a recognisable key and shape. `config/redact.json` rules
  and the secrets dir catch the ones a machine knows about.
- **Sessions of jawans not started through toli**: an omp, claude or codex session the user starts by hand, and the
  non-omp harnesses' own session logs, are not touched; only the log toli captures from them (`output.log`) is masked.
- omp's raw `N.bash.log`, `N.eval.log` and `local/N.log` files, until `scrub --apply` runs; the `async-result` message
  omp injects when a background job ends unwaited (a `wait` result is masked; this message is not a tool result, so no
  hook sees it); a file `read`; and everything omp keeps outside tool results: **the model's own messages**. omp
  has no hook that rewrites them, so a value a jawan types into its reply stays in its transcript. Every jawan is told
  not to: its omp agent prompt (src/harness/agents.ts) and the brief template's Rules (docs/brief-template.md) say to
  report a secret scan's match as its rule and location (`file:line`, key name), never the value.
- JSON escaped twice (JSON inside a string inside a log line that was already escaped), XML and HTML forms
  (`<password>x</password>`), and `:=`.
- A line of more than 64 KB without a newline, or a private key block of more than 256 KB, is released before it is
  complete; a secret straddling that cut can slip through.
- Logs other writers keep: the lead service's `logs/lead.log` and the gate and build logs a jawan's commands produce
  are written by their own processes and are not masked as they are written.
- Text a jawan types into toli's own records (`task note`, a hold's question and options in the backlog, a report it
  writes with `task done --report`): a delegation report is masked when it is sent, and inbox items when they are
  written, but the backlog itself keeps what was typed.
- Text written before this existed: `bin/toli scrub` (below) finds it in old run logs and session files; inbox items
  already written keep what they hold.

## Logs already on disk

`bin/toli scrub [--since <date>] [--apply]` finds, with the same rules, the secrets in the jawan run logs and session
files toli can see: each run's `output.log` and the `*.log` beside it, the session dir the run record names (omp's
session logs and its raw `N.bash.log`, `N.eval.log` and `local/N.log` files), the job and lead session dirs under
`state/`, and `logs/*.log`. **It is opt-in and a dry run by default**: without `--apply` it prints each file it would
change with a count (paths and counts, never a matched value) and writes nothing. It touches nothing outside toli's root
and those recorded session dirs and follows no symlink.

**What scrub leaves alone, exactly**, and says so in its output:

- the files of a jawan run toli's records show active (`bin/toli runs`), of a headless job whose `state/runs/<id>.json`
  names a live pid (its `state/job-sessions/<id>` dir), and the lead's `state/lead/sessions` while a headless turn, an
  interactive lead session or a `lead attach` is alive;
- **any file another process has open, whether or not a record names it**: running services hold `logs/lead.log`,
  `peer.log`, `catch-up.log` and the like open, and a job's omp holds its session log open. `--apply` replaces a file
  by renaming a new one over it, which would leave such a process writing to a file that no longer has a name, so every
  line it wrote after the scrub would be lost. scrub asks the system (`/proc/<pid>/fd` on Linux, `lsof` elsewhere)
  before it makes the backup and again just before the rename, and prints `skipped <file>: open`. If it cannot ask
  (`lsof` missing or failing), it rewrites nothing that it could not check, says so in one line, and exits 1. Run scrub
  again once the process has closed the file; the window between the last check and the rename is a few milliseconds,
  and a file that grew in it is skipped as changed;
- a file that changed while it was read, or whose backup already exists;
- a file over 200 MB (named in the output).

A file scrub cannot read or write (no permission, no space) is reported as `failed <file>: <error class>`, left as it
was with no backup or temp file behind, and does not stop the run; the exit code is 1 if any file failed.

`--apply` rewrites the files it names. Before replacing one it keeps the original as `<file>.pre-scrub`, next to it, mode
0600, and it refuses (naming the file) when that backup already exists, so a backup is never overwritten and a file with
a stale backup is left as it is. The new content goes through a temp file and a rename, keeping the file's mode and
times, and a session log stays valid JSON. A backup holds the secrets it was made to remove; it is the only copy of
them, so delete it once you no longer need the way back:

```text
# restore one file (cp keeps the file's mode), then drop its backup
cp state/jawans/<run>/output.log.pre-scrub state/jawans/<run>/output.log && rm state/jawans/<run>/output.log.pre-scrub
# delete every backup under toli's root (and do the same in a session dir outside it that a run record names)
find state logs -name '*.pre-scrub' -delete
```

`bin/toli doctor` has a `redaction` line: it reads the last week's logs, newest first, for a few seconds at most, and
warns, with paths and counts, when they hold values the redactor would mask. It is the cue to run `scrub`.
