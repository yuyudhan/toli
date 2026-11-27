# toli docs

New here? Read the [README](../README.md) first, then [install](install.md) and [set up](setup.md).

## Using toli

| Page                               | What it covers                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------------- |
| [install.md](install.md)           | The one-line installer, versions, upgrading                                     |
| [setup.md](setup.md)               | "set up toli": the first-run checklist, persona names, setup by hand            |
| [how-it-works.md](how-it-works.md) | The lead and jawans, a request start to finish, proof, safety rules, records    |
| [projects.md](projects.md)         | Registering projects (clone or link), workspace strategies, project setup, data |
| [delivery.md](delivery.md)         | How work lands: delivery modes, standing grants, forges and PRs, no-mistakes    |
| [jobs.md](jobs.md)                 | Scheduled jobs, the per-minute ticker, results arriving in chat                 |
| [fleet.md](fleet.md)               | Several machines: coordinator and workers, queues and picking a machine, sync   |
| [sardars.md](sardars.md)           | One lead per machine: lead service, talk, delegation, the shared task list      |
| [disk.md](disk.md)                 | The disk keeper: low disk never stops work; what it deletes, in what order      |
| [memory.md](memory.md)             | Preferences, learnings, notes; the memory budget; pruning                       |
| [helpers.md](helpers.md)           | Private per-machine scripts on launchd, systemd, or crontab                     |
| [harnesses.md](harnesses.md)       | omp, Claude Code, Codex, Cursor, Grok, pi; `bin/toli spawn`; the lead guard     |
| [redaction.md](redaction.md)       | Secret redaction of jawan output: where, what it masks, what it does not        |
| [cli.md](cli.md)                   | Every slash command and every `bin/toli` command                                |

Found a bug in toli? Peers and colleagues may report it as a GitHub issue at <https://github.com/yuyudhan/toli/issues>:
see [reporting-bugs.md](reporting-bugs.md) for `bin/toli issue`, the built-in `toli` project and what the redactor
removes.

## Templates the lead fills in

| Page                                                 | Used for                              |
| ---------------------------------------------------- | ------------------------------------- |
| [brief-template.md](brief-template.md)               | Every jawan brief                     |
| [verify-brief-template.md](verify-brief-template.md) | The independent verifier on ship work |

## Working on toli itself

| Page                             | What it covers                                                               |
| -------------------------------- | ---------------------------------------------------------------------------- |
| [development.md](development.md) | Changing toli safely: `bin/toli commit`, the installed runtime, the gate, CI |
| [releasing.md](releasing.md)     | Versions and cutting a release                                               |
| [publishing.md](publishing.md)   | Publishing to a fresh public repository                                      |
