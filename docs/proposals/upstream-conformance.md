# Proposal: upstream conformance, so the registry shrinks

Status: draft for discussion. No code yet.

## The question

`registry/` describes upstream repos that ship no `skill-solidly.yml`. Every new upstream adds an entry, and every upstream reorganization adds a `versions` block. This proposal asks how the registry can shrink instead: what can skill-solidly work out by itself, and what would make authors ship the rest.

**Working thesis:** most of a registry entry can be worked out from conventions upstream repos already follow. A manifest should only be needed for what is specific to skill-solidly: params, dependencies, peers, parts vs exports, workflows and changelog.

**Verdict, in short:** the thesis mostly holds for **which skills a repo exports** and for its **license**. It fails in four places: package **names** (consumers depend on them, so they can't just be worked out), **dependencies** (never machine-readable upstream), **free directory walks** (wrong for 4 of the 6 skill repos), and the Agent Skills `metadata` field (string values only, so it can't carry params). Doing the inference also turned up two places where the hand-written registry is *less* faithful to upstream than the inferred result would be.

## 1. Measurements

Method: each of the 9 registry repos was fetched at its pinned `versions[].from` commit. A prototype inference ran over each one, and its result was compared field by field with the registry entry. The prototype is a throwaway script and is not in this branch. It used these rules, in order:

1. a `SKILL.md` at the repo root makes a one-skill package (`.`);
2. otherwise, `.claude-plugin/marketplace.json`: each plugin with a relative `source` gives a plugin dir, and a plugin whose `source` is a `github` object naming this same repo means the repo root;
3. otherwise, `.claude-plugin/plugin.json` at the root makes the root a plugin dir;
4. in each plugin dir, the skills are its `skills/` folder plus the plugin.json `skills` entries. Per the Claude Code plugin reference, `skills` *adds to* the default `skills/` scan; it doesn't replace it. Each entry is a folder of skill folders, or one folder that holds a `SKILL.md`;
5. otherwise, a walk of every `SKILL.md` (what `scripts/draft-registry-entry.mjs` does today).

A skill's name comes from its frontmatter `name`, or else from its folder name.

### Exports

| Repo | Registry exports | Inferred from plugin files, exact match | Differences | Naive walk (draft script) |
|---|---|---|---|---|
| addyosmani/agent-skills | 26 | 26 | none | **fails**: `.opencode/skills` is a symlink to `skills/`, so every skill appears twice |
| humanlayer/skills | 7 | 7 | none (7 plugins, one skill each) | 7, correct |
| JuliusBrussee/caveman | 22 | 22 | none | **fails**: `plugins/caveman/skills/` holds copies of 6 skills |
| mattpocock/skills | 30 | 27 | the registry also exports `misc/*` (3); the plugin leaves them out | 39: picks up the 9 `in-progress/*` skills |
| michael-denyer/pstack-claude | 69 | 69 | none | 70: picks up `grok/skills/pstack-routing` |
| unclebob/ub-mode | 1 (`.`) | 1 | none | 1, correct |
| unclebob/crapper, dryer, mutator | 0 | 0 | none | 0, correct |
| **Total** | **155** | **152** | 3 | correct for 2 of the 6 skill repos |

Every hand exclusion that the registry's comments explain matches a choice the author already made in their plugin files: Matt's `in-progress/` and `deprecated/`, caveman's plugin copies, pstack's Grok-only skill. The authors already ship a list of their skills. It just isn't ours.

The 3 differences are Matt's `misc/` skills, and there the **registry contradicts the author**. Matt's `AGENTS.md` says `misc/` is "kept around but rarely used, not promoted", and that the plugin "ships exactly the promoted set". The human-written entry added them anyway.

### Other fields

| Field | Inferable? | Evidence |
|---|---|---|
| `versions[].from` | **Not needed** | Inference reads the layout at the pinned commit, so it is never stale and never needs a new block. This is the largest maintenance saving: today every upstream reorganization costs a new `versions` block. |
| `license` | 9/9 from `LICENSE` (SPDX match on the first line), corroborated by `plugin.json` `license` in 5 | For caveman, inference is *more* accurate than the registry. The registry says "Apache-2.0 (some files MIT)". Upstream's `LICENSING.md` says everything is Apache-2.0 since 3.0.0, and the pinned plugin is 5.1.0. |
| `homepage` | 9/9 | It is just `https://github.com/<owner>/<repo>`. |
| `description` | 9/9 from some source, of varying quality | `plugin.json` or `marketplace.json` for the 5 plugin repos, the skill's own description for ub-mode, `pyproject.toml` for the 3 CLIs. The registry rewrote all of them. It doesn't matter: `normalizePackage` keeps the package `description`, but nothing at resolve time or run time reads it. |
| `name` | **No, without breaking consumers** | See below. |
| `dependencies` | **0 of 3** | ub-mode's README links crapper, dryer and mutator as prose, and nothing upstream machine-readable says so. Mutator also needs crapper at `../crapper`, which no manifest field can express today. |
| parts vs exports | **Better than the registry** | pstack marks its 24 `principle-*` skills `user-invocable: false`: background skills that `poteto-mode` loads, which is what a `part` is. The registry exports all 69. |
| invocation | **Present upstream and lost today** | 16 of Matt's 27 plugin skills, 2 of caveman's and 1 of HumanLayer's set `disable-model-invocation: true`. Matt's Codex `agents/openai.yaml` files say the same (`policy.allow_implicit_invocation: false`). `renderWrapper` writes only `name` and `description`, so a wrapper for `grill-me` becomes model-invoked unless the consumer writes `invocation: explicit`. caveman-explore's `context: fork`, `agent` and `model` are dropped the same way. |
| changelog | 2 by convention | `CHANGELOG.md` (Matt, changesets) and `CHANGES.md` (pstack) sit at the package root. Neither is declared, so `bump` shows neither. |
| Non-skill plugin parts | Detectable, not carried | caveman's plugin activates its mode with `SessionStart`/`UserPromptSubmit` hooks, and HumanLayer's `rpi` ships 5 subagents. skill-solidly runs no package code, so a consumer gets the skills without them, and nothing tells the consumer so. |

### Why names can't simply be inferred

The package `name` is part of the contract. It keys `bindings`, `packages` and `sources` in `resolved.json`, consumers' `args.<name>` entries for packages they reach transitively, and the `{{skill-solidly binding <package> …}}` placeholders. The registry's names follow no rule:

- `mattpocock-skills` and `caveman` match the plugin name;
- `addyosmani-agent-skills` and `humanlayer-skills` are `<owner>-<repo>` (the plugin and marketplace names, `agent-skills` and `skills`, would collide);
- `pstack-claude`, `ub-mode` and the CLIs are the repo name.

So a name has to be fixed at the moment a repo first gets a description, and kept from then on. That applies to an upstream manifest as well: if Matt shipped `name: skills`, every consumer's `args.mattpocock-skills` would stop applying. `unusedArgs` would at least make this fail loudly rather than silently.

### What breaks the thesis

1. **A free walk is wrong.** A walk that ignores author-declared surfaces got 4 of 6 skill repos wrong, through symlinked mirrors, per-agent copies, beta folders and agent-specific variants. Inference is only sound when it reads what the author *declared*: a root `SKILL.md`, plugin files, or a single conventional `skills/` folder. The walk stays a drafting aid.
2. **Names** need a human, once (see above).
3. **Dependencies** need a human, and the mutator `../crapper` gap shows that some dependencies can't be expressed at all yet.
4. **Agent Skills `metadata` is string→string**, and has no namespacing scheme. ("Arbitrary key-value mapping… a map from string keys to string values.") Params, dependencies and peers are maps and lists, so they can't live there without breaking the standard. Matt's one nested `metadata.credits` shows that some tools tolerate nesting, but tolerance isn't a basis for a format.
5. **Author signals disagree across ecosystems.** Matt's `misc/` is outside the Claude plugin but linked into `~/.agents/skills` by `scripts/link-skills.sh`. "The author's list" can mean different things per agent, so inference has to pick one source and say which.

The revised thesis: **a manifest is needed for what is specific to skill-solidly, plus the package's name.** The rest can be inferred from declared surfaces, and *only* from declared surfaces.

## 2. Options

### A. Zero-config inference at resolve time: **recommend**, under strict constraints

A repo with no manifest gets an **inferred manifest**, built from its files at the pinned commit. Today such a repo gets `source: 'none'` and no exports.

Constraints that keep resolution deterministic and `check` strict (AGENTS.md's Code Review Rules):

- **Read the pinned tree, not the working tree.** Inference reads `git ls-tree`/`git show <sha>:path` from the checkout's recorded commit. A dirty submodule then can't change the result, and `check` (offline) computes exactly what `sync` did.
- **No symlinks, no escapes.** A symlinked folder (Addy's `.opencode/skills`) is skipped, not followed. A `source` or `skills` path with a `..` segment, an absolute path, or one that leaves the repo is an error, like any other manifest path.
- **Never fetch from inference.** A marketplace `source` of type `github`, `url`, `git-subdir`, `npm`, `archive` or `command` is ignored, except a `github` source that names the same repo. Inference must never add a repo to the graph or fetch a replaced default. `command` sources are never run.
- **Read only `skills` fields.** Hooks, `commands`, `agents`, `mcpServers` and the rest are only *noted*, never acted on. `sync` prints, for example, "caveman's plugin also ships hooks (SessionStart, UserPromptSubmit); skill-solidly installs skills only", so the consumer knows the skill may behave differently than under the plugin.
- **Versioned rules.** The inference rules carry a version (`inference: 1`), recorded per package in `resolved.json`. A CLI release that changes the rules bumps it, and `check` fails on the mismatch, as it already does for files written by another CLI version. The same pin always means the same exports under the same rules.
- **Ambiguity stops instead of guessing.** Several marketplaces that disagree, two skills with one name, or a plugin dir with no skills is an error that names the files and suggests a registry entry or a consumer `extensions` entry. Codex's `.agents/plugins/marketplace.json` and `.codex-plugin/plugin.json` are read as a second source only when no Claude plugin files exist. A conflict between the two is an error, not a merge.
- **Name.** An inferred package keeps today's fallback: `repo.split('/')[1]`. That is already what a manifest-less repo is called, so it changes nothing. A clash (two repos named `skills`) already fails with "two packages are named …". The consumer then names one in `extensions`.

Precedence becomes: **own manifest > registry entry overlaid on the inferred manifest > inferred manifest**, then the consumer's `extensions` on top. Inference doesn't replace the registry. It shrinks each entry to the delta that needs a human.

**Inheriting invocation (a separate, smaller change).** When an enable entry has no `invocation`, it defaults to the skill's own declared mode: `disable-model-invocation: true`, or Codex `allow_implicit_invocation: false`, means `explicit`. Today the default is `auto`. This fixes a fidelity bug that exists today, but it changes generated wrappers. See the migration notes.

### B. A versioned spec plus a JSON Schema: **recommend the schema, reject a SKILL.md-metadata format**

- **Do:** publish a JSON Schema for both the package and the consumer `skill-solidly.yml`, versioned with an optional top-level `spec: 1`. Put it in the repo at a stable path, and in SchemaStore later so editors validate the file with no plugin. The schema documents only what `normalizePackage` and `loadConsumer` already enforce, and a test keeps the two in step.
- **Don't:** put params, dependencies or peers under SKILL.md `metadata`. The standard limits metadata to string values, so a skill-solidly section there would either break the standard or have to encode YAML inside strings. Both are worse than one small file beside the skills. It would also spread one package's signature across N files, and the package-level fields (dependencies, workflows, changelog) belong to no single skill.
- **Maybe, later:** a single scalar per-skill hint, such as `metadata: { skill-solidly-role: part }`, would let a one-skill package mark itself as a building block with no manifest at all. The existing `user-invocable: false` already says nearly the same thing, so read that first, and add a key only if real packages need more.
- **Extend the standard, don't compete with it.** The open standard has no repo or collection manifest, no dependencies and no versioning. `skill-solidly.yml` fills exactly that gap and nothing else. The spec page should say so, and it should list the SKILL.md and plugin fields that skill-solidly reads, so authors see that their existing files already count.

### C. CLI support for authors: **recommend `init --package` and a package lint; reject a badge for now**

- `skill-solidly init --package [dir]` promotes the draft script. It runs the inference (A) and writes a `skill-solidly.yml` that holds **only what inference doesn't already give**: a `name` (it suggests the registry's name if an entry exists, so consumers keep working), and commented stubs for params, dependencies, peers, workflows and changelog. When inference fully covers the repo, it says so and writes only `name:`. Ambiguities found by inference become questions in the comments.
- `skill-solidly check --package [dir]`, or a separate `lint` command, validates a package from the author's side, with no consumer: the schema, every export and part has a `SKILL.md`, frontmatter `name` matches its folder (the standard requires this), param defaults resolve inside the repo, workflow templates use only known placeholders, the changelog file exists, and the declared name matches the registry name if an entry exists.
- The existing `action.yml` gains a `package: true` mode, so an author's CI runs that lint on every PR.
- **Reject a badge** until there are consumers to point at. Today it would advertise a proof of concept.

### D. Upstreaming: **recommend, by hand and with consent; retire entries per commit**

- `skill-solidly init --package --from-registry` writes the entry's delta as an upstream `skill-solidly.yml`, with a ready PR description that says what the file does and doesn't do (no runtime dependency, no code runs). A maintainer of this repo opens the PR by hand, one repo at a time, only where the manifest gives the author something: params, dependencies or a changelog. No bulk PRs.
- **Retire per commit, not per repo.** The own-manifest check already runs at the pinned commit, so a consumer pinned before upstream's adoption still needs the entry. An entry gets `upstream_manifest_since: <sha>`. `check-registry.mjs` flags entries whose upstream default branch has a manifest. The entry is deleted only when no supported pin predates that commit, or kept as a frozen stub.
- **Name continuity is the gate.** The upstream PR proposes the registry's name, and `check-registry.mjs` fails if upstream's manifest uses a different name while the entry still exists.

### E. What makes it worth an author's while

Honestly, for 6 of the 9 repos measured here (no params, no dependencies), the answer is **nothing, and with inference they need nothing**. The registry shrinks because those entries become empty, not because authors adopt. The real draws are narrower:

1. **Params instead of forks.** This is the strongest. Every "fork it and edit the prompt" issue on a skills repo is a param waiting to be declared, and consumers can then configure the skill with no fork to maintain. This is what `init --package` should point authors toward.
2. **Real dependencies.** ub-mode is the case: its gates are real dependencies, pinned and checked out beside it. Today that lives in a registry entry the author never sees.
3. **`bump` shows their changelog.** It is cheap to opt into, and inferring `CHANGELOG.md`/`CHANGES.md` (option A) means authors who already keep one get this for free.
4. **Vendored workflows.** These are for authors who ship CI jobs, like heyhoomin/skills' reviewer.
5. **Discovery: defer.** A generated index (registry entries plus known manifests, each with its params) would be useful once there are users. Building it now would be marketing without an audience.

### F. Where the registry lives

| Option | Verdict |
|---|---|
| Inside the composer (today) | **Keep for now.** The registry is versioned with the CLI, so `check`'s CLI-version check covers it. The cost is that a registry fix waits for a CLI release. |
| A separate repo, consumed as a pinned dependency | **Recommend once entries are mostly deltas.** It would be pinned by gitlink like everything else and recorded in `resolved.json`, and moved with `bump`. Registry fixes then ship without a CLI release, still pinned and still deterministic. |
| Consumer-local only | **Reject as the only home.** `extensions` already covers the local case, and sharing descriptions is the point of a registry. |

## 3. Recommended phased plan

**Phase 0: measure in CI (small, no contract change).** Add the inference as a library function, and add a `check-registry.mjs` mode that reports inferred-vs-registry differences for every entry, as in the table above. Fix the caveman license string.

**Phase 1: inference for manifest-less repos.** Repos with no manifest and no registry entry get an inferred manifest, under the constraints in A. Also infer changelog by convention. This only adds: such repos have no exports today, so no existing consumer's output changes.

**Phase 2: shrink the registry to deltas.** The registry overlays inference instead of replacing it. Rewrite each entry as its delta, and keep every current name and export set unchanged, so consumers see no difference:

- addyosmani, humanlayer, caveman: `name` only;
- pstack: `name` only (keeping all 69 as exports; moving `principle-*` to `parts` is a separate, announced change);
- mattpocock: `name` plus the 3 `misc/*` exports;
- ub-mode: `name` plus dependencies;
- crapper, dryer, mutator: `name` only, or nothing.

Add a way to remove an inferred export, for entries whose layout outgrows the author's list.

**Phase 3: author tooling.** `init --package`, `check --package`, the action's `package: true` mode, and the JSON Schema with `spec: 1`.

**Phase 4: invocation fidelity.** Wrappers default to the skill's declared invocation mode. Ship this in its own release, with a migration note, because it changes wrappers.

**Phase 5: upstreaming and the registry's home.** Open upstream PRs where E applies (ub-mode first, for its dependencies). Add `upstream_manifest_since` and retirement. Move the registry to a pinned repo if it is still useful by then.

## 4. Contract changes that need a migration note

| Change | Phase | Affects | Note |
|---|---|---|---|
| `resolved.json` `packages.<n>.manifest` gains the values `inferred` and `registry + inferred` (and `… + consumer extension`), plus a new `inference` field (rule version) | 1–2 | readers of `resolved.json` that match on `manifest` | Additive within `"version": 1` per `docs/resolved-json.md`. Document the new values, and tell readers not to treat the field as a closed enum. |
| A manifest-less, unregistered repo goes from no exports to inferred exports | 1 | consumers that depend on such a repo | Only adds: nothing that resolved before changes. `enable` can now name those skills. |
| The registry merges over inference instead of replacing it, plus a way to remove an inferred export (`exports: { name: null }` or `exclude: [...]`) | 2 | registry entries; consumer `extensions` (they use the same merge) | `extensions` semantics change if `null` starts to mean "remove". Pick one form and document it in README's Registry section. |
| pstack `principle-*` move from exports to parts | later | consumers that enable them | They would need `allow_part: true`. Announce it, or never do it. |
| `enable` without `invocation` inherits the skill's declared mode | 4 | every consumer that enables a skill marked `disable-model-invocation` or `allow_implicit_invocation: false` (16 of Matt's 27 plugin skills, for example) | Wrappers change. `check` fails until `sync`, which is correct. Consumers who want the old behavior write `invocation: auto` explicitly, so the parser has to tell an explicit `auto` from an absent field. |
| New flags and commands: `init --package`, `check --package` (or `lint`), the action's `package: true` | 3 | none (additive) | README update in the same PR. |
| Optional top-level `spec: 1` in `skill-solidly.yml` | 3 | none (optional) | An unknown future `spec` value fails loudly. |
| A registry `upstream_manifest_since` field | 5 | registry format only | Internal to the registry. |

Package names don't change in any phase. That is deliberate, and the plan depends on it.

## 5. Open questions for you

1. **Matt's `misc/`:** follow the author (drop the 3 exports in a migration) or keep them in the registry delta? The plan keeps them for now.
2. **Should `user-invocable: false` mean `part`?** That would be correct for pstack, but it is a breaking change for its consumers. Should inference apply it only to repos with no registry entry?
3. **Which agent's list wins** when the Claude and Codex plugin files disagree: error out, or prefer `targets[0]`? The plan errors out.
4. **Should inference be opt-out per consumer** (for example `infer: false`), for consumers who want only hand-reviewed descriptions?
5. **Tool placement:** mutator's `../crapper` needs a way to say "check this dependency out at a sibling path", which no manifest field covers. Is that in scope for this effort, or for a separate "tools" design (`tools` is already accepted by `normalizePackage` but unused)?
6. **Plugin parts we don't carry** (hooks, subagents): is a printed notice enough, or should a consumer have to acknowledge them, for example with a peer-like `requires: hooks` check that fails until they opt in?
7. **The registry's home:** is a pinned registry repo (F) worth the extra checkout in every consumer, or should the registry stay bundled until it is nearly empty?
