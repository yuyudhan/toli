# Reporting toli bugs

Anyone who uses toli, people and their peers, colleagues, leads and jawans alike, may report a toli bug or a missing
feature as a GitHub issue at <https://github.com/yuyudhan/toli/issues>. Open one in the browser, or let toli file it,
redacted first:

    bin/toli issue "<title>" --body "<what happened, what you expected, how to reproduce>"
    bin/toli issue "<title>" --body-file <file>
    bin/toli issue "<title>" --body-file <file> --dry-run

Issues are public: put nothing in one that you would not post on the internet, whatever the redactor catches.

## `bin/toli issue`

The title and the body (exactly one of `--body` and `--body-file`) pass through the redactor below. When `gh auth status
--hostname github.com` succeeds, `bin/toli issue` runs `gh issue create` on `yuyudhan/toli` and prints the new issue's
URL as its last line. The repository is fixed, host included: `GH_HOST` and `GH_REPO` in the environment do not
redirect it. The title is one argument of the `gh` command, never part of a shell string, and the body goes through a
private temporary file (a folder only you can read, the file mode 0600) that is removed afterwards, even when `gh`
fails. When `gh` fails after the check, nothing is recorded locally and the command exits non-zero with `gh`'s reason.

When `gh` is not installed or not logged in to github.com, nothing goes to GitHub: the redacted report is filed as a
local task under the built-in `toli` project (the body as its note, `bin/toli task list`), and the command says so, so
the bug is not lost and can be reported once `gh` works.

`--dry-run` prints the redacted title and body and files nothing, on GitHub or here; run it first on a long report.

The command prints how many items it redacted. It refuses, with a non-zero exit and nothing filed, when the title or the
body has fewer than two words of two letters or more left outside the placeholders (a report that was all token and
address): say what went wrong in words. A refusal never repeats the removed text.

## toli's own work has a project everywhere

`toli` is a built-in project on every machine, its checkout the toli root. `bin/toli task add toli "<title>"`,
`job add --project toli`, `spawn --project toli` (or `--task` of a toli task) and `bin/toli project path toli` work
with no `project add`. A toli task's jawan works in place in that checkout, on its current branch, with no worktree or
task branch ([development.md](development.md)), and lands its work with `bin/toli commit toli`. Nothing is written to
`data/projects.json` for it, so `bin/toli project list` does not show it, and `project set|setup|drop`, `push`, `pr`
and `workspace prepare` do not apply to it.

A project registered under the name `toli` (`project add` or `project link`) takes the name's place, and a checkout of
toli registered under another name keeps working under that name.

## Redaction rules

The redactor removes what it can recognise and errs toward removing too much. It first drops invisible characters
(zero-width spaces and joiners, soft hyphens), folds full-width letters to plain ones, and reads Cyrillic or Greek
look-alike letters inside a Latin word as Latin, so none of them can split a secret or a name away from the rules. Each
finding becomes a placeholder:

| Found                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Becomes    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------- |
| What [the jawan-output redactor](redaction.md) masks: private-key blocks; tokens shaped like GitHub, GitLab, Slack, AWS, Google, Stripe, npm, SendGrid and Hugging Face keys; JWTs; authorization headers; credential fields; this machine's own `config/redact.json` rules and secrets-file values. Also: `sk-`, Google OAuth, DigitalOcean and Shopify token shapes, bare `Bearer` and `Basic` credentials                                                                                                                                                                                                                                                                                                                         | `<secret>` |
| The value, however short, after a credential name (`password`, `pass`, `token`, `secret`, `api_key`, `authorization`, `auth`, `cookie`, `session`, `signature`, ...) as `name=value`, `name: value`, `"name": "value"` or `--token <value>`; the whole value of an `Authorization:` header whatever its scheme (`Digest`, `AWS4-HMAC-SHA256`, ...; a `Bearer`, `Basic` or `Token` word stays); the user and password of a `.netrc` block, a `.pgpass` line and `docker login -p`; `AGE-SECRET-KEY-` keys; AWS account ids (in an ARN, or after `account`); hardware serial numbers after the word `serial`                                                                                                                           | `<secret>` |
| Hex runs of 32 characters or more (hashes, session ids; a 40-character commit id stays), and generated-looking strings of 32 characters or more mixing upper case, lower case and digits                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | `<secret>` |
| URLs, path and query included, except toli's own repository's; `user@host:path` git remotes and `host:/path` targets (NFS mounts, rsync). They go before any password in them is masked, so a credentialed URL (`https://user:pw@host/group/repo.git`, `postgres://...`, `DATABASE_URL=...`) leaves nothing behind                                                                                                                                                                                                                                                                                                                                                                                                                   | `<url>`    |
| Email addresses and `user@host`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | `<email>`  |
| Home-directory paths (`/home/<user>/...`, `/Users/<user>/...`, `/root/...`, `~/...`, `~<user>/...`, `$HOME/...`, this machine's home); any other absolute path of two segments or more outside the system's own folders; any Windows path from a drive (`C:\Users\<user>\...`, `c:/users/...`, `D:\Projects\...`); Windows network paths (`\\server\share\...`)                                                                                                                                                                                                                                                                                                                                                                      | `<path>`   |
| IPv4 and IPv6 addresses, with a port or prefix, and MAC addresses                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `<ip>`     |
| Host names: a dotted name ending in a host suffix (`.com`, `.io`, `.internal`, `.local`, `.lan`, ...), or three lower-case labels or more                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `<host>`   |
| Names toli knows on the machine: the OS user and host name; this machine's and the fleet's names and ssh targets (and the projects `fleet status` last reported from other machines); paired peers and their people, with each dash-separated piece of a peer or host name (`macOS-Ana-MacBook-Pro` gives `Ana`) and a name glued to a device word (`anamac` gives `ana`); the persona's names; git's user name, email address and the name of its domain (unless a public mail provider's); registered projects, with the owner, group and forge-host names of their repository URLs; and any hyphenated word ending in `-svc`, `-service`, `-api`, `-backend`, `-frontend`, `-engine`, `-worker` or `-app` that is not a file name | `<name>`   |

Kept: file names, code such as `os.path.join`, `github.com`, `gitlab.com` and `bitbucket.org`, toli's own repository's
URLs, versions, times, UUIDs, 40-character commit ids, the system's own paths (`/usr`, `/etc`, `/tmp`, `/var/log`, ...),
and paths into toli's own code (`src/`, `tests/`, `docs/`, `bin/`, `scripts/` under the checkout), which stay as
checkout-relative paths so a stack trace still points at the right file. Names toli knows are matched as whole words in
any case; a name of two characters or more counts, and the words `toli`, `root`, `localhost`, `local`, `home`, `user`,
`users` and `admin` are never treated as names; neither are toli's own command words (those in the synopsis of
[cli.md](cli.md)) when they come from a machine, peer, host or project name (a peer called `issue` does not hide `bin/toli
issue`), nor the device words in a host name (`mac`, `macbook`, `pro`, `laptop`, ...).

The redactor cannot know every private word: a project's code name that toli has not registered, a customer's name, a
person's surname or any name in a log line (toli knows first names, machine and peer names, not surnames). Run
`--dry-run`, read what would go out, and after filing read the issue on GitHub and edit anything it missed. A secrets
folder `bin/toli issue` may not read does not stop a report; the rules that can be applied still are.
