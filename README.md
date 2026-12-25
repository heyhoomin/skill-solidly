# skill-solidly

A package manager for agent skills that uses git itself as the package format.

- **Pinned by gitlink.** Every package is a git submodule pinned to an exact commit.
- **Flat.** Dependencies of dependencies are checked out side by side under `third_party/agent-skills/`.
- **Referenced, not registered.** Packages live outside the agents' skill folders. Only the exports you enable get a small generated wrapper on the agent's menu.
- **Extended, never forked.** Skills declare parameters, like functions. A parameter's default is a *reference* to another package's skill, and you override it by passing your own skill, or a wrapper of the default.
- **No package code runs.** `sync` only fetches, checks out and writes files.

Status: proof of concept.

## Quick start

```sh
skill-solidly init              # writes skill-solidly.yml
# edit it, then:
skill-solidly sync              # resolve, fetch, write wrappers and .skill-solidly/resolved.json
git add -A && git commit
```

In CI and session-start hooks:

```sh
skill-solidly sync --frozen     # fetch exactly the recorded commits, change nothing
skill-solidly check             # fail if anything disagrees
```

## Consumer manifest

`skill-solidly.yml` at your repo root:

```yaml
targets: [claude, codex]              # agents to write wrappers for
dependencies:                         # alias: owner/repo#ref (branch, tag or commit)
  review-loop: heyhoomin/review-loop#main
enable:                               # alias:export, the skills put on the menu
  - review-loop:review-round
settings:                             # shared values: every package with a param of this name gets it
  issue_tracker: github
args:                                 # arguments to one package's params (win over settings)
  review-loop:
    round_cap: 3
    claude_reviewer: ./skills/my-reviewer      # a local skill replaces the default
pins:                                 # settle a version conflict (optional)
  mattpocock/skills: 6634aff3416b6cd9cc6ac825ab68349096ff35eb
extensions: {}                        # manifests for repos that ship none (optional)
context:                              # extra reading for a skill, loaded only when relevant (optional)
  review-loop:review-round:
    - file: ./docs/agents/review-lessons.md          # a file in this repo...
      when: a reviewer fails twice in a row
    - file: "acme/agent-notes/review/rounds.md#main" # ...or in a (private) package
      when: a round will not converge
```

**Where a param's value comes from**, in order: the package's entry under `args`, then a shared `settings` entry of the same name, then the package's default. `resolved.json` records which one won for every param (`sources`). A setting no package declares is an error, since it is almost always a typo, and a setting whose type doesn't fit one package's param fails with a hint to give that package its own value under `args`.

**Context** keeps repo-specific knowledge (incident lessons, house rules, examples) in your repo or a private package instead of in the shared skill. The wrapper lists each file with its condition, so the agent reads it only when that condition applies, and `resolved.json` lists it under the skill's directory for skills run without a wrapper.

## Package manifest

`skill-solidly.yml` at a package's root:

```yaml
name: review-loop
description: One line
exports:                              # skills a consumer may enable: name -> directory with a SKILL.md
  review-round: skills/review-round
params:                               # the package's signature
  round_cap: { type: int, default: 5 }
  issue_tracker: { type: "enum[none, github, linear]", default: none }
  claude_reviewer: { type: skill, default: "heyhoomin/reviewer-claude#main" }
dependencies: {}                      # packages always needed: alias -> owner/repo#ref
peers:                                # things the consumer must provide; checked, never fetched
  - { kind: agents-md-section, section: Code Review Rules }
tools: {}                             # reserved
capabilities: [github.pr.read]        # reserved
```

- **Optional params:** `default: null` means "unset"; the skill falls back to its own behaviour, and the wrapper says so. A param with no `default` key must be given an argument.
- **Param types:** `string`, `int`, `bool`, `enum[a, b]`, `skill`, `file`, and `list<…>` of any of them. Interface types such as `skill<reviewer@^1>` are accepted and not checked yet.
- **References:** `owner/repo[/path/to/dir]#ref` or `./path` in the consumer repo. Without a path, a skill reference means the package's only export.
- **Peer kinds:** `agents-md-section` (a heading in AGENTS.md or CLAUDE.md), `file`.

## How resolution works

1. Start from the consumer's `dependencies`.
2. For each package, add its `dependencies`, and for each skill or file param, the consumer's argument if it passed one, otherwise the default reference. A replaced default is never fetched.
3. When two packages want the same repo at different commits: a consumer `pins` entry wins; otherwise, if one commit is an ancestor of the other, the newer one wins; otherwise sync stops and asks for a pin.
4. Check out each package at `third_party/agent-skills/<repo>`, write `.skill-solidly/resolved.json` (packages, commits, who requested each, and every param's resolved binding), and generate wrappers.

## Wrappers

For each enabled export and target, sync writes a `SKILL.md` into the agent's skill folder (`.claude/skills/` for Claude Code, `.agents/skills/` for Codex):

```markdown
---
name: review-round
description: <copied from the package's skill>
---
<!-- skill-solidly:generated begin -->
Read third_party/agent-skills/review-loop/skills/review-round/SKILL.md and follow it. This wrapper only binds its parameters.

Bindings (resolved by skill-solidly; the skill refers to these by name):
- round_cap: 3
- claude_reviewer: skills/my-reviewer
<!-- skill-solidly:generated end -->
<!-- Notes for this repo go below this line; skill-solidly never changes them. -->
```

Everything below the generated block is yours and survives every sync. Scripts read the same bindings from `.skill-solidly/resolved.json`.

## Registry

`registry/<owner>/<repo>.yml` describes upstream repos that ship no manifest (exports, dependencies, license). Lookup order: the package's own `skill-solidly.yml`, then the consumer's `extensions`, then the registry. In this proof of concept the registry ships inside the composer.

## What `check` verifies

- every package's gitlink matches `resolved.json`, and no submodule under `third_party/agent-skills/` is unexplained;
- bindings and the package set still follow from the manifests;
- every bound skill and every export has its `SKILL.md`;
- every peer is satisfied;
- every wrapper's generated block matches what sync would write.

## Tests

```sh
pnpm install && pnpm test
```

## License

MIT
