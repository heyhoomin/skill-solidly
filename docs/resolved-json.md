# `skill-solidly/resolved.json`: the runtime contract

`skill-solidly sync` writes `skill-solidly/resolved.json` at the consumer's repo root, and the consumer commits it. It is the one thing a package's skills and scripts may rely on at run time. Packages need **no runtime dependency on skill-solidly**: they read this file (or call `skill-solidly bindings` / `skill-solidly path` where the CLI is available).

The current format is `"version": 1`. Fields may be added within a version; anything that changes or removes a field bumps it.

```json
{
  "version": 1,
  "checkouts": {
    "heyhoomin/skills": { "sha": "…", "path": "skill-solidly/packages/heyhoomin-skills", "requested": ["…"], "requestedBy": ["(consumer) review-loop"] }
  },
  "packages": {
    "review-loop": {
      "repo": "heyhoomin/skills",
      "subdir": "skills/review-loop",
      "sha": "…",
      "path": "skill-solidly/packages/heyhoomin-skills/skills/review-loop",
      "manifest": "package",
      "registryVersion": "…",
      "requestedBy": ["(consumer) review-loop"]
    }
  },
  "bindings": {
    "review-loop": {
      "round_cap": 5,
      "issue_tracker": "github",
      "claude_reviewer": { "skill": "skill-solidly/packages/heyhoomin-skills/skills/reviewer-claude" },
      "extra_patterns": null
    }
  },
  "sources": { "review-loop": { "round_cap": "default", "issue_tracker": "shared setting" } },
  "context": { "<skill dir>": [{ "file": "docs/review-lessons.md", "when": "a reviewer fails twice" }] },
  "workflows": {
    ".github/workflows/review-loop-claude-review.yml": {
      "package": "review-loop",
      "workflow": "claude-review",
      "template": "skill-solidly/packages/heyhoomin-skills/skills/review-loop/workflows/claude-review.yml"
    }
  },
  "dirs": { "heyhoomin/skills": "skill-solidly/packages/heyhoomin-skills" },
  "wrappers": [".agents/skills/review-round/SKILL.md", ".claude/skills/review-round"]
}
```

| Field | Meaning |
|---|---|
| `checkouts` | One entry per repo: the pinned commit, the submodule path, and `requested`: every literal ref the manifests asked for, sorted, plus `pins: <ref>` when the consumer pins the repo. `check` compares `requested` with the manifests, since offline it can't re-resolve the refs. `sync --frozen` initializes exactly these checkouts. |
| `packages` | One entry per package, keyed by its manifest `name`: its repo, folder in the repo (`subdir`, absent for a repo's root package), install `path`, where its manifest came from (`package`, `registry`, `… + consumer extension`), the registry block used, and who asked for it. A local package (one in the consumer's own tree) has `"local": true` and its `path`, and no `repo`, `subdir` or `sha`. |
| `bindings` | Every param of every package, **defaults included**: a package never needs its own copy of its defaults. Values are plain JSON, `null` for an unset optional param, `{ "skill": path }` or `{ "file": path }` for references, lists for `list<…>`. Paths are relative to the repo root. |
| `sources` | Where each binding came from: `consumer argument`, `shared setting` or `default`. |
| `context` | Extra reading the consumer attached to a skill, keyed by the skill's folder, each with the condition for reading it. |
| `workflows` | Each vendored workflow, keyed by the file `sync` writes in the consumer: the package and workflow it comes from, and the template it was rendered from. |
| `dirs`, `wrappers` | Bookkeeping for `sync` (stable folder names, wrappers it owns: files, and the `.claude/skills/<name>` symlinks to them). |

## Reading it from a package

- **Find the file** at the git top level of the working directory. A script running inside a package's checkout (a submodule) should also try the superproject (`git rev-parse --show-superproject-working-tree`). `$SKILL_SOLIDLY_RESOLVED` may name the file explicitly.
- **Read only your package's entries**, by the `name` in your manifest: `bindings["<name>"]`, `packages["<name>"].path`.
- **Fail loudly** when the file or your bindings are missing, with a hint to run `skill-solidly sync`; don't fall back to defaults of your own.
