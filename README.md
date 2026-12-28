<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/skill-solidly-logo-dark.svg">
    <img src="assets/skill-solidly-logo.svg" alt="skill-solidly logo: a skill cartridge sliding into an agent" width="112">
  </picture>
</p>

# skill-solidly

A package manager for agent skills that uses git itself as the package format.

- **Pinned by gitlink.** Every repo a project uses is one git submodule, pinned to an exact commit.
- **Flat.** Dependencies of dependencies are checked out side by side under `skill-solidly/packages/`.
- **You decide the agent's surface.** Packages live outside the agents' skill folders. Only the skills you enable get a small generated wrapper on the agent's menu, under the name, description and invocation mode you choose. Building blocks stay building blocks.
- **Extended, never forked.** Skills declare parameters, like functions. A parameter's default is a *reference* to another skill, and you override it by passing your own, or a wrapper of the default.
- **No package code runs.** `sync` only fetches, checks out and writes files.

Status: proof of concept.

## Install

skill-solidly is a Node CLI (Node 20 or later) on npm. Your repo needs no `package.json`: run it with your package manager's one-off runner, pinned to a version, so everyone on the project runs the same one.

| Package manager | Run without installing | Or install globally |
|---|---|---|
| pnpm | `pnpm dlx skill-solidly@0.1.0 sync` | `pnpm add -g skill-solidly@0.1.0` |
| npm | `npx skill-solidly@0.1.0 sync` | `npm install -g skill-solidly@0.1.0` |
| yarn | `yarn dlx skill-solidly@0.1.0 sync` | |
| bun | `bunx skill-solidly@0.1.0 sync` | `bun add -g skill-solidly@0.1.0` |

Pin the version in session hooks and CI. A global install keeps whatever version each machine last installed, and `check` will flag files written by another version. Each release is published from this repo's `release.yml` with npm provenance, so the version on npm traces back to its commit here.

## Quick start

```sh
skill-solidly init              # writes skill-solidly.yml
# edit it, then:
skill-solidly sync              # resolve, fetch, write wrappers and skill-solidly/resolved.json
git add -A && git commit
```

In CI and session-start hooks:

```sh
skill-solidly sync --frozen     # fetch exactly the recorded commits, change nothing
skill-solidly check             # fail if anything disagrees
```

Or in GitHub Actions, with the CLI then on `PATH` for later steps:

```yaml
- uses: heyhoomin/skill-solidly@<sha>
  with:
    check: true                 # default
```

To move one dependency to a newer commit and see what that changed:

```sh
skill-solidly bump <alias> [ref]  # rewrite its ref in skill-solidly.yml, sync, print the commits and workflow changes
```

For scripts and CI steps: `skill-solidly bindings <package> [param]` prints a package's bindings as JSON (a skill or file binding prints as its path), and `skill-solidly path <package>` prints where it's installed. Packages don't need the CLI at run time, though: [`docs/resolved-json.md`](docs/resolved-json.md) documents the file they can read directly.

Add `skill-solidly/` to your linters' and formatters' ignore lists.

## Consumer manifest

`skill-solidly.yml` at your repo root:

```yaml
targets: [claude, codex]              # agents to write wrappers for
dependencies:                         # alias: owner/repo[/package-dir]#ref (branch, tag or commit), or ./dir for a package in this repo
  file-pr: heyhoomin/skills/skills/file-pr#main
  review-loop: heyhoomin/skills/skills/review-loop#main
enable:                               # the agent's surface: alias:skill, or an object
  - file-pr:file-pr
  - { skill: review-loop:review-round, description: "Handle a review round that came back." }
  - { skill: review-loop:start-review, invocation: explicit }   # only when called by name
settings:                             # shared values: every package with a param of this name gets it
  issue_tracker: github
args:                                 # one package's own values (win over settings)
  file-pr:
    after_open: review-loop:start-review         # alias:skill names another dependency's skill
  review-loop:
    round_cap: 3
pins:                                 # settle a version conflict (optional)
  mattpocock/skills: 6634aff3416b6cd9cc6ac825ab68349096ff35eb
extensions: {}                        # manifests for repos that ship none (optional)
context:                              # extra reading for a skill, loaded only when relevant (optional)
  review-loop:review-round:
    - file: ./docs/agents/review-lessons.md          # a file in this repo...
      when: a reviewer fails twice in a row
    - file: "acme/agent-notes/review/rounds.md#main" # ...or in a (private) repo
      when: a round will not converge
workflows:                            # CI workflows to copy into this repo (optional; see "Vendored workflows")
  review-loop:claude-review: .github/workflows/review-loop-claude-review.yml
```

**Enabled skills** shape what the agent sees:

| Field | Meaning |
|---|---|
| `skill` | `alias:skill` |
| `as` | its name on the menu (default: the skill's name) |
| `description` | what the model reads to decide when to use it (default: the skill's own) |
| `invocation` | `auto` (default), or `explicit`: only when called by name. Claude Code gets `disable-model-invocation: true`; agents with no such switch don't get the skill at all |
| `allow_part` | required to put a building block (a package's `parts`) on the menu |

**Where a param's value comes from**, in order: the package's entry under `args`, then a shared `settings` entry of the same name, then the package's default. `resolved.json` records which one won (`sources`). A setting no package declares is an error (likely a typo), and so is an `args` entry that reaches no param: a key that names no dependency alias or package in the graph, a param that package doesn't declare (the message lists the params it does), or a package-name key for a package whose alias already has its own, non-empty `args` entry (an empty `args.<alias>:` gives nothing, so the name's entry is read). `args` are keyed by dependency alias, or by package name for a package reached through another one.

**Context** keeps repo-specific knowledge (incident lessons, house rules) in your repo or a private repo instead of in the shared skill. The wrapper lists each file with its condition, so the agent reads it only when that applies; `resolved.json` lists it under the skill's directory for skills run without a wrapper.

## Package manifest

`skill-solidly.yml` at a package's root. A repo can hold several packages, one per directory with a manifest, like a skills monorepo; they share one checkout and one commit.

```yaml
name: review-loop
description: One line
exports:                              # entry points: skills meant for an agent's menu
  review-round: review-round
parts:                                # building blocks: used by other skills, enabled only on opt-in
  review-address-or-punt: review-address-or-punt
params:                               # the package's signature
  round_cap: { type: int, default: 5 }
  issue_tracker: { type: "enum[none, github, linear]", default: none }
  claude_reviewer: { type: skill, default: "../reviewer-claude" }                   # same repo, same commit
  extra_patterns: { type: file, default: null }                                     # optional: unset by default
dependencies: {}                      # packages always needed: alias -> reference
peers:                                # things the consumer must provide; checked, never fetched
  - { kind: agents-md-section, section: Code Review Rules }
workflows:                            # CI workflows a consumer may vendor: name -> template in the package
  claude-review: workflows/claude-review.yml
changelog: CHANGELOG.md               # a file in the package that `bump` shows the diff of (optional)
```

- **Skill folders:** an export or part maps a name to a folder holding a `SKILL.md`; `.` means the package's own folder, so a one-skill package can simply be the skill folder with a manifest beside its `SKILL.md`.
- **Param types:** `string`, `int`, `bool`, `enum[a, b]`, `skill`, `file`, and `list<…>` of any of them. Interface types such as `skill<reviewer@^1>` are accepted and not checked yet. `default: null` makes a param optional.
- **References:**

  | Form | In a consumer manifest | In a package manifest |
  |---|---|---|
  | `owner/repo[/path]#ref` | a repo, package, skill or file | the same |
  | `./path`, `../path` | from the repo root; as a dependency, a [local package](#local-packages) | from the package's directory, within its repo (same commit) |
  | `alias:skill` | a skill of a declared dependency | not allowed |

  Without a path, a skill reference to a repo means its root package's only skill.
- **Peer kinds:** `agents-md-section` (a heading in AGENTS.md or CLAUDE.md), `file`.
- **Changelog:** `changelog` names a file inside the package (relative to its folder; no `.` or `..` segment, no absolute path). When [`bump`](#bumping-a-dependency) moves the package's repo, it prints that file's diff between the old and new commit (`git diff <old> <new> -- <path>`). Any format works: skill-solidly reads none, it shows what was added.

## Local packages

A dependency can be a folder in your own repo: `dependencies: { pr-body: ./agent-skills/pr-body }`. The folder has a package manifest like any other, so your own skills get params, defaults that point at upstream skills, parts and wrappers, without a repo of their own.

- **Nothing is checked out for it.** It is read from your working tree, at whatever commit you have checked out, and `resolved.json` records it as `{ "local": true, "path": … }` with no `repo` or `sha`.
- **Its relative references stay in your repo**, from the package's folder: `../helper` is another local package or skill, `./template.md` a file beside it.
- **Its remote references are fetched as usual**, so a local package that wraps an upstream skill names it as a param default (`default: "mattpocock/skills/skills/engineering/pr#<sha>"`), and that upstream is pinned once, with everything else.
- Keep local packages outside the agents' skill folders, like any package: only the wrapper sync writes for an enabled skill goes on the menu.

## How resolution works

1. Start from the consumer's `dependencies`.
2. For each package, follow its `dependencies` and, for each skill or file param, the consumer's argument or setting if given, otherwise the default. A replaced default is never fetched.
3. One commit per repo. When two packages want the same repo at different commits: a `pins` entry wins; otherwise, if one commit is an ancestor of the other, the newer one wins; otherwise sync stops and asks for a pin.
4. Check out each repo once at `skill-solidly/packages/<owner>-<repo>`, find the packages in it, write `skill-solidly/resolved.json` (checkouts, packages, every param's binding and its source, context), and generate wrappers.

## Bumping a dependency

`skill-solidly bump <alias> [ref]` moves one dependency of `skill-solidly.yml`, runs `sync`, and prints what moved:

```text
bump review-loop, file-pr (heyhoomin/skills) to 3f1c0a9e5b21: head of main, the repo's default branch
  heyhoomin/skills: 2b713189c717 -> 3f1c0a9e5b21
    2b713189c717..3f1c0a9e5b21: 2 commit(s)
      3f1c0a9 Let the reviewer job take a model input
      9e04b12 Fix a typo in review-round
  vendored workflows changed:
    .github/workflows/review-loop-claude-review.yml: +3 -1
```

- **Which commit.** With `ref` (a branch, tag or full commit), the dependency names that from now on. Without it, a dependency on a branch or tag keeps naming it and moves to its newest commit. A dependency pinned by commit moves to the head of the repo's default branch, and is written as that commit, so it stays pinned: pinning by commit is a choice to move only when asked, and `bump` is the asking. Bump to a release branch or tag by naming it.
- **Only the ref changes.** The file's comments, quoting and layout are kept: `bump` replaces the ref inside that one value and nothing else.
- **One checkout, one commit.** Every dependency in `skill-solidly.yml` on the same repo at the same ref (two packages of one monorepo, say) moves with it.
- **`sync` still decides.** The usual [resolution](#how-resolution-works) runs, so a dependency on a branch elsewhere in the graph can move too; the report lists every repo whose commit changed, with the commit range (`<old>..<new>`) read from the checkout's history. A repo settled by a `pins` entry can't be bumped this way: change the pin.
- **Changelogs.** For each package in a moved repo whose manifest declares a [`changelog`](#package-manifest), the report includes that file's diff between the two commits, or says it's unchanged. A path that is a directory at either commit, or missing at both, is named as such and not diffed; a diff over 16 MiB, or one git can't fetch the file for, is reported as unavailable.
- **Workflows.** Each vendored workflow whose rendered file changed is listed with its lines added and removed (its generated header, which names the commit, aside).
- **Errors.** A [local package](#local-packages) has no pin and can't be bumped. A ref that isn't on the remote (a commit too) is refused before anything is written, and so is a `skill-solidly.yml` that is a symlink. If `sync` fails, `skill-solidly.yml` is put back; run `skill-solidly sync --prune` to settle the checkouts (and drop any package the failed sync registered). If the history needed for a commit range can't be fetched, the report says the list is unavailable; the bump itself has still happened.

`bump` only fetches, checks out, reads history and writes files, like `sync`: no package code runs.

## Vendored workflows

A package can ship a CI workflow, such as a GitHub Actions job that runs one of its skills. A consumer that wants it maps it to a file under `.github/workflows/`, and `sync` renders the package's template into that file. The copy runs from the consumer's own repo:

- **No cross-repo code at run time.** Nothing calls `uses: owner/repo/...@sha`, so a repo that restricts Actions needs no allow-list entry for the package.
- **Every bump shows its real diff.** Moving a pin rewrites the file, so the consumer's pull request shows exactly what changed in the workflow, not just a new commit SHA.
- **The consumer keeps its own trigger.** A package's workflow is usually a reusable one (`on: workflow_call`). The consumer's own small workflow calls it with `uses: ./.github/workflows/<file>.yml`, choosing the triggers, secrets and inputs.

A template is the workflow itself, with placeholders that `sync` fills in from `resolved.json`:

| Placeholder | Becomes |
|---|---|
| `{{skill-solidly path <package>}}` | where the package is installed |
| `{{skill-solidly binding <package> <param>}}` | the param's value; a `skill` or `file` binding becomes its path, `null` becomes nothing |
| `{{skill-solidly binding? <package> <param>}}` | the same, or nothing when that package or param isn't in the graph |
| `{{skill-solidly checkouts}}` | every repo checkout's path, space-separated, for a job to fetch with `git submodule update --init` |

- **Plain values only.** A value must be letters, digits, `.`, `_`, `/` and `-`. Anything else fails `sync`, so a manifest can never put YAML or an Actions expression (`${{ … }}`) into the workflow.
- **A generated header.** The file starts with a header naming its package, commit and template.
- **Ownership.** `sync` never overwrites a workflow without that header. It removes the file when the consumer drops the mapping.
- **Bumps go through a person or a session.** A GitHub App token can't push changes to `.github/workflows/`, so pin bumps that change a vendored workflow are pushed from a session or by hand.

## Wrappers

For each enabled skill, sync writes one `SKILL.md`, never a copy per agent. It goes in the cross-agent folder, `.agents/skills/<name>/`, which Codex and other agents read. Claude Code reads `.claude/skills/`, and the `claude` key on an enable entry says how it gets the wrapper:

- `claude: link` (the default): `.claude/skills/<name>` is a relative symlink to `../../.agents/skills/<name>`. Same file, nothing to keep in step.
- `claude: import`: `.claude/skills/<name>/SKILL.md` is its own small file that imports the shared wrapper with `@../../../.agents/skills/<name>/SKILL.md` (with a plain "read this file" line too, in case a Claude Code version doesn't expand `@` in skills). Below its end marker you write instructions only Claude should get.

```yaml
enable:
  - review-loop:review-round                               # one file, linked
  - { skill: file-pr:file-pr, claude: import }             # Claude gets extra notes
```

**One shared folder.** If `.claude/skills` is itself a symlink to `.agents/skills` (one folder both agents read), sync writes each wrapper once, in `.agents/skills/<name>/`, and no per-skill link (inside the shared folder it would point at itself). Skills you wrote yourself in that folder are left alone. A skill enabled with `invocation: explicit` keeps Claude's `disable-model-invocation: true` in that one file, so Codex sees it as an ordinary skill; `claude: import` needs two folders and is refused.

Switching between the two is safe: sync never writes through a link, and it refuses to turn a file with Claude-only notes (or extra files) back into a link until you move them. Links are per skill, so skills you wrote yourself in `.claude/skills/` are left alone, and sync refuses to replace one. Two exceptions:

- A skill enabled with `invocation: explicit` is Claude Code only (it is the target that can keep a skill off the model's own choices), so it is a real file in `.claude/skills/` and is not written to `.agents/skills/`.
- With `targets: [claude]` alone, wrappers are real files in `.claude/skills/`.

On Windows, clone with `git config core.symlinks true` (and Developer Mode on) so the links check out as links; `skill-solidly check` reports a broken one.

A wrapper looks like this:

```markdown
---
name: review-round
description: <yours, or the package skill's own>
---
<!-- skill-solidly:generated begin -->
Read skill-solidly/packages/heyhoomin-skills/skills/review-loop/review-round/SKILL.md and follow it. This wrapper only binds its parameters.
Package: review-loop, installed at skill-solidly/packages/heyhoomin-skills/skills/review-loop (paths the skill gives relative to its package start there).

Bindings (resolved by skill-solidly; the skill refers to these by name):
- round_cap: 3
- claude_reviewer: skill-solidly/packages/heyhoomin-skills/skills/reviewer-claude
A bound skill reads its own bindings from skill-solidly/resolved.json (bindings → its package) when it runs.
<!-- skill-solidly:generated end -->
<!-- Notes for this repo go below this line; skill-solidly never changes them. -->
```

A wrapper lists only its own package's bindings. Deeper ones are read by each bound skill when it actually runs, so the menu stays small however deep the graph goes. Everything below the generated block is yours and survives every sync.

## Registry

`registry/<owner>/<repo>.yml` describes upstream repos that ship no manifest: their skills, dependencies and license. Upstream is always fetched unmodified; an entry only describes it. Entries so far: `mattpocock/skills` (30 skills), `addyosmani/agent-skills` (26), `juliusbrussee/caveman` (22), `humanlayer/skills` (7), `michael-denyer/pstack-claude` (69), `unclebob/ub-mode`, and the `unclebob/crapper`, `dryer` and `mutator` CLIs that ub-mode depends on. In this proof of concept the registry ships inside the composer.

**Precedence.** For each package:

1. **The package's own `skill-solidly.yml` wins.** Once an upstream ships one, the registry entry is ignored for that repo, so upstreams can take ownership of their manifest at any time.
2. Otherwise, for a repo's root package, **the registry entry**.
3. Then the consumer's **`extensions`** entry for it (keyed `owner/repo`, or `owner/repo/dir` for a package in a folder), if any, is overlaid on whichever of the two was used: maps such as `exports` and `params` merge key by key, other fields are replaced. The consumer has the last word in its own repo.

`resolved.json` records which applied (`manifest`: `package`, `registry`, `registry + consumer extension`, …).

**Versions.** Upstreams move files around, so an entry is a list of `versions`, oldest first. Each block holds from its `from` commit onward, until a later block's `from`:

```yaml
name: mattpocock-skills
license: MIT
versions:
  - from: 6634aff3416b6cd9cc6ac825ab68349096ff35eb
    exports:
      code-review: skills/engineering/code-review
  # when upstream reorganizes, add a block instead of editing the old one:
  # - from: <first commit with the new layout>
  #   exports:
  #     code-review: skills/review/code-review
```

`sync` uses the newest block whose `from` is the pinned commit or one of its ancestors, and records it (`registryVersion`). A commit older than every block gets the oldest block. Whatever block applies, `check` verifies that every skill it names exists at the pinned commit, so a stale entry fails loudly instead of silently.

**Maintaining entries.** `node scripts/draft-registry-entry.mjs <checkout> <owner/repo>` drafts an entry from a local checkout (review it by hand). `node scripts/check-registry.mjs` checks every block of every entry against GitHub.

## What `check` verifies

- every checkout's gitlink matches `resolved.json`, and no submodule under `skill-solidly/packages/` is unexplained;
- each repo is still asked for exactly what it was asked for at the last `sync` (its literal refs and pin, recorded as `requested`): `check` resolves offline from the recorded commits, so a ref bumped in a manifest without `sync` would otherwise pass;
- bindings, their sources, context and the package set still follow from the manifests;
- every bound skill, export and part has its `SKILL.md`, and every context file exists;
- every peer is satisfied;
- every wrapper's generated block matches what sync would write;
- every vendored workflow matches, byte for byte, what sync would render.

## This repo's own PRs

skill-solidly uses itself: the root [`skill-solidly.yml`](skill-solidly.yml) pins [heyhoomin/skills](https://github.com/heyhoomin/skills)' `file-pr` and `review-loop`, so this repo's PRs go through that review loop, with its Claude reviewer job vendored to `.github/workflows/review-loop-claude-review.yml`. The pin moves in its own PR, which shows the job's diff.

## Releasing

`npm version <patch|minor|major>` bumps `package.json` and tags `vX.Y.Z`; `git push --follow-tags` runs `.github/workflows/release.yml`, which installs and tests with pnpm, then publishes that version with trusted publishing (no npm token stored) and provenance. The publish step alone uses the npm CLI: npm documents trusted publishing for its own CLI only. The tag must match `package.json`'s version. Once npm has the version, a second job creates the GitHub Release for the tag, with notes generated from the merged PRs.

## Tests

```sh
pnpm install && pnpm test
```

## License

MIT
