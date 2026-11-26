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

| Where jawan output is kept or forwarded                                                | How it is masked                                                                                |
| -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `bin/toli spawn` runs: stdout and stderr into `output.log` (src/jawans/attempt.ts)     | the harness runs under `src/jawans/redact-run.ts`, which masks its pipes into the log           |
| `bin/toli exec` (a delegated prompt): the log and the output the caller gets           | `runTee` (src/core/util.ts) masks both                                                          |
| The finished run's report tail and the adopted-run tail (`outcomeMessage`)             | masked again when built, which also covers a log written before this existed                    |
| Inbox items, `inbox add`, peer deliveries, `talk` words, delegation reports            | `addInboxItem`, `inbox add` and `talk` mask the text; a delegation report masks its report file |
| omp's own session log, for a command's output (`bash`, `eval`, `debug`, `ssh` results) | the `tool_result` hook of `.omp/extensions/toli.ts` (src/harness/tool-redact.ts), see below     |

The harness's own stdout and stderr still reach nothing but the log: toli never forwards them to a terminal. Exit
codes and signals are the harness's own: the runner ends with the same code, or re-raises the same signal once the
output is flushed. A run keeps going if its supervisor dies, as before: the runner, not the supervisor, is the
harness's parent.

## What it masks

Fixed rules (src/jawans/redact-rules.ts), each named: `private-key` (a PEM block, `BEGIN` through `END`),
`authorization-header` (`Authorization: Bearer|Basic|Digest|Token <value>`), `bearer-token`, `cookie-header`,
`aws-access-key-id`, `github-token`, `gitlab-token`, `slack-token`, `stripe-key`, `google-api-key`, `jwt`, `npm-token`,
`atlassian-token` (Atlassian API tokens, `ATATT...`), `sendgrid-key`, `huggingface-token`, `llm-api-key` (`sk-...`),
`url-credentials` (the password in `scheme://user:password@host`), `cli-secret-flag` (`--password <value>`) and
`secret-field`: the value of a JSON, YAML, env or code field whose key ends in `password`, `passwd`, `passphrase`,
`secret`, `token`, `api_key`, `access_key`, `private_key`, `credential`, `authorization` or `cookie` (any case,
`_` or `-`; a quoted value of four or more characters, or an unquoted one of eight or more with a digit; the key stays).

It never masks a placeholder (`${API_KEY}`, `<your key>`, `true`, `null`), a short ordinary word, or a key that only
contains one of those words (`tokenizer`, `max_tokens: 4096`, `password_hash`). Ordinary output (code, diffs, test
logs, JSON with other keys) comes through byte for byte, including bytes that are not UTF-8. Masking twice changes
nothing. Several MB of log text take well under a second.

Two kinds of exact values are masked wherever they appear, as `file-value` and `env-value`: the values in the files
under the machine's secrets dir (`~/.config/toli-secrets/`, or the dirs `secretsDirs` names), and the credential-named
values of toli's own root `.env*` files.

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

omp has a supported `tool_result` hook, and toli's extension uses it: a command's output is masked before omp records
it. Only the tools that return a command's output are masked. A file `read` is left alone, because an edit built on a
masked read would write the mask into the file. The extension is loaded where omp starts in toli's own folder (the
lead, `bin/toli exec`, scheduled jobs and the jawans of toli's own tasks); a jawan working in another project's folder
does not load it, so its omp session log is not covered. toli never patches omp.

## What it does not cover

- Secrets a jawan wrote to a file itself (a report, a note, a script, a commit).
- Secrets in shapes no rule knows: a bare password on its own line (`jq -r .password`), a key without a recognisable
  prefix and without a key name beside it, a password in prose. `config/redact.json` rules and the secrets dir catch
  the ones a machine knows about.
- omp's session log for a jawan that does not load the extension, and everything omp keeps outside tool results
  (the model's own messages, a file `read`).
- A line of more than 64 KB without a newline, or a private key block of more than 256 KB, is released before it is
  complete; a secret straddling that cut can slip through.
- Logs other writers keep: the lead service's `logs/lead.log` and the gate and build logs a jawan's commands produce
  are written by their own processes and are not masked as they are written.
- Text a jawan types into toli's own records (`task note`, a hold's question and options in the backlog, a report it
  writes with `task done --report`): a delegation report is masked when it is sent, and inbox items when they are
  written, but the backlog itself keeps what was typed.
- Text written before this existed: `bin/toli scrub` masks old run logs and session logs (below); inbox items already
  written keep what they hold.

## Logs already on disk

`bin/toli scrub [--since <date>] [--dry-run]` applies the same rules to the jawan run logs and session logs toli can
see: each run's `output.log` and the `*.log` beside it, the session dir the run record names (omp's session logs), the
job and lead session dirs under `state/`, and `logs/*.log`. It touches nothing outside toli's root and those recorded
session dirs, follows no symlink, skips a run that is still active and a file that changed while it was read, keeps
each file's mode and times, and prints only paths and counts, never a matched value. `--dry-run` counts without
writing. A session log is rewritten in place: its text changes, its JSON stays valid.

`bin/toli doctor` has a `redaction` line: it reads the last week's logs (for a few seconds at most) and warns, with
paths and counts, when they hold values the redactor would mask. It is the cue to run `scrub`.
