# Releasing toli

How a toli release is cut. Installing and upgrading are in [install.md](install.md); the quality gate every change
passes (`just check`, `just verify`, hooks, CI) is in [development.md](development.md).

`just verify`, which every release runs, ends with an install smoke test: it clones the committed HEAD into a
temporary bare repository, tags it with package.json's version if needed, and runs `install.sh --yes` against it over
`file://`. On a checkout without `config/machine.json`, doctor's `fail machine` line is expected and tolerated.

## Versions

- Releases are annotated git tags `vX.Y.Z` (semver); pre-releases look like `v1.0.0-rc.1` and are never picked as
  "latest" by the installer or `bin/toli upgrade`.
- `package.json` `version` is the version of the tree; `CHANGELOG.md` has one section per release, newest first.
- Patch: fixes. Minor: new commands or behaviour. Major: a change that needs users to act (layout, contract).

## Release notes are generic

The repository, its CHANGELOG, tag messages and GitHub Releases are public. Write every CHANGELOG section, commit
message and release note generically: "a Linux worker", "a laptop behind a strict firewall", "a project with a live
dev stack", "the user". Never name a client, a client's project, a machine, a person, a company email address, a
private network address or host, or a ticket key from another tracker. The `internal-names` guard
(`scripts/internal-names.ts`, run by `just check` and CI over tracked files, and by `.githooks/commit-msg` over commit
messages) fails on such names; `just release` refuses a CHANGELOG section that holds one before it commits, and
refuses a tag message that holds one before it publishes the GitHub Release. Add a new internal name with
`bun scripts/internal-names.ts hash <name>` (the list is stored hashed); allow a needed occurrence (the default
persona name, an open-source credit) in `scripts/internal-names-allow.txt`.

## Cutting a release

Feature work lands on `develop` ([development.md](development.md)); `main` moves only here. Releases happen only on
the owner's word for that release, and pushing needs a second, explicit yes at the prompt.

    just release --dry-run patch     # rehearse everything in a temporary clone; nothing here changes
    just release patch               # or minor, major, or an explicit v1.4.0

`just release [patch|minor|major|vX.Y.Z] [--dry-run] [--remote <name>]` (default `patch`, remote `origin`):

1. Requires branch `develop`, a clean working tree (`git status --porcelain` empty), and a local `main` that
   `develop` contains and that no worktree has checked out (each refusal names the command that fixes it).
2. Computes the version from package.json (or takes the explicit one) and refuses one that is not newer than both
   package.json and the latest `v*` tag, or whose tag already exists.
3. Bumps `package.json` and writes the CHANGELOG.md section: a section drafted ahead on `develop`
   (`## vX.Y.Z - unreleased`) is kept and gets the date; otherwise a `## vX.Y.Z - <date>` section is generated from
   the commits since the last tag (merge and `Release ...` commits skipped), grouped by `feat:` / `fix:` prefixes,
   gitmoji, or the leading verb (Add... -> Added, Fix... -> Fixed, Remove/Drop... -> Removed, the rest Changed).
   Commits it as `Release vX.Y.Z` on `develop`.
4. Verifies that commit, the exact tree that is tagged and pushed: `bun run check` as a recorded gate
   (`bin/toli gate run toli --recipe "bun run check"`), then the smoke checks (`scripts/verify.ts`; together they are
   `bun run verify`). The push's pre-push hook finds the gate's pass for that commit and does not run the suite again.
   A failure takes the release commit back off `develop`.
5. Merges `develop` into `main` (a fast-forward: `main` never gets commits of its own) and creates the annotated tag
   `vX.Y.Z` on the release commit, whose message is the section.
6. Asks `Push main, develop and vX.Y.Z to origin (<url>)? [y/N]` and pushes all three atomically only on `y`.
   Otherwise it prints the push command to run later, and the `gh release create` command to run after it.
7. Refreshes this machine's installed runtime (`bin/toli self sync`), so the live session runs the release commit.
8. After a push to a GitHub remote, publishes the GitHub Release: `gh release create vX.Y.Z --repo <owner/name>
--verify-tag --title vX.Y.Z --notes-file <notes> --latest` (a pre-release gets `--prerelease --latest=false`
   instead), whose notes are the tag's message (`toli vX.Y.Z` and the CHANGELOG section). `--verify-tag` makes gh
   refuse rather than create a tag of its own. Needs `gh` logged in with push access to the repository; when it
   fails, the tag is already pushed and the same `gh release create` command finishes the release.
9. Then keeps only the newest 5 published GitHub Release entries (`GITHUB_RELEASES_KEPT` in `src/release/prune.ts`),
   by creation time: it deletes each older one with `gh release delete <tag> --repo <owner/name> --yes`. Drafts are
   left alone and do not count toward the 5. It never passes `--cleanup-tag`, so every version tag and every
   CHANGELOG section stays. Each release therefore removes the oldest entry from the releases page. A failed `gh`
   call (no login, network, a refusal) never stops the release: a failed list prunes nothing, and each failed delete
   prints one line with the same `gh release delete` command to run by hand, then the remaining deletes still run.

`--dry-run` clones `develop` into a temporary directory (with `main` from this repository), runs `bun install`, and
does steps 1-5 there (the verify run included), prints the release commit and tag, and removes the clone. It never
asks and never pushes. The clone carries a `.git/toli-release-dry-run` marker so the build-place guard lets a build
through `bin/toli build-slot` run there ([disk.md](disk.md#builds-outside-the-clones)).

### Tagging a version already in package.json

When package.json already has the version and CHANGELOG.md its section but no tag exists (how v0.1.0 was cut), run
`just release vX.Y.Z`: the release skips the bump and the commit, fast-forwards `main`, tags HEAD (after verify) and
asks to push.

## The release URL

The public repository is https://github.com/yuyudhan/toli. Its URL is set in two places:

- `install.sh`: the `TOLI_REPO_URL` default near the top;
- `src/release/release.ts`: the `TOLI_REPO_URL` constant (used by `bin/toli upgrade` when the clone has no `origin`).

Both accept a `TOLI_REPO_URL` environment variable instead. README.md and docs/install.md lead with
`https://yuyudhan.github.io/toli/install`, which the site's `sync-installers` workflow (yuyudhan/yuyudhan.github.io,
every 15 minutes) keeps equal to `install.sh` at the latest GitHub release's tag, checked against GitHub's blob of that
file at the tag. After `just release`, publish it at once with
`gh workflow run sync-installers.yml -R yuyudhan/yuyudhan.github.io`. The fallback
`https://raw.githubusercontent.com/yuyudhan/toli/main/install.sh` serves the same script, since `main` moves only at a
release. Either way the script installs the latest release tag (or the `--version` named).
