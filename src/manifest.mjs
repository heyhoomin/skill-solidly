// Manifests: `skill-solidly.yml` at a package's or a consumer's root, plus
// registry entries for upstream repos that ship none.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export const MANIFEST = 'skill-solidly.yml';
// Everything the composer owns lives in one visible folder (agents' search
// tools such as ripgrep skip dot-folders by default).
export const STATE_DIR = 'skill-solidly';
export const PACKAGES_DIR = `${STATE_DIR}/packages`;
export const RESOLVED = `${STATE_DIR}/resolved.json`;

const here = dirname(fileURLToPath(import.meta.url));
export const registryDir = () => process.env.SKILL_SOLIDLY_REGISTRY ?? join(here, '..', 'registry');

export function readYaml(path) {
  return YAML.parse(readFileSync(path, 'utf8')) ?? {};
}

/**
 * Parse a reference. Forms:
 *   owner/repo#ref               a repo's root package (as a skill: its only skill)
 *   owner/repo/some/dir#ref      a directory inside a repo: a package, a skill or a file
 *   ./dir  ../dir                a path: in a consumer manifest, from the repo root;
 *                                in a package manifest, from the package's directory
 *                                (same repo, same commit)
 *   alias:skill                  (consumer manifest) a skill of a declared dependency
 */
export function parseRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) throw new Error(`bad reference: ${JSON.stringify(ref)}`);
  if (ref.startsWith('./') || ref.startsWith('../')) return { local: ref.replace(/\/$/, '') };
  const named = /^([\w.-]+):([\w.-]+)$/.exec(ref);
  if (named) return { alias: named[1], skill: named[2] };
  const m = /^([\w.-]+)\/([\w.-]+)((?:\/[^#]+)?)#(.+)$/.exec(ref);
  if (!m) throw new Error(`bad reference "${ref}": expected owner/repo[/path]#ref, ./path or alias:skill`);
  const [, owner, name, path, version] = m;
  return { repo: `${owner}/${name}`.toLowerCase(), path: path.replace(/^\//, '').replace(/\/$/, '') || '', ref: version };
}

const PARAM_TYPES = /^(string|int|bool|skill|file|enum\[[^\]]+\]|list<(string|skill|file|enum\[[^\]]+\])>)$/;

/** Validate and normalize a package manifest (the package-side fields only). */
export function normalizePackage(raw, fallbackName) {
  const errors = [];
  const pkg = {
    name: raw.name ?? fallbackName,
    description: raw.description ?? '',
    exports: raw.exports ?? {},   // entry points: meant to be put on an agent's menu
    parts: raw.parts ?? {},       // building blocks: used by other skills, enabled only on explicit opt-in
    params: {},
    dependencies: raw.dependencies ?? {},
    peers: raw.peers ?? [],
    tools: raw.tools ?? {},
    capabilities: raw.capabilities ?? [],
    workflows: raw.workflows ?? {}, // CI workflows a consumer may vendor: name -> template file in the package
    changelog: raw.changelog ?? null, // a file in the package that `bump` shows the diff of
  };
  for (const [name, spec] of Object.entries(raw.params ?? {})) {
    const s = typeof spec === 'object' && spec !== null ? spec : { type: 'string', default: spec };
    const type = String(s.type ?? 'string').replace(/\s+/g, ' ');
    // Interface-typed skills (skill<reviewer@^1>) are reserved: accepted, not checked yet.
    const base = type.replace(/<[\w-]+@[^>]+>/g, '');
    if (!PARAM_TYPES.test(base.replace(/, /g, ','))) errors.push(`param ${name}: unknown type "${type}"`);
    pkg.params[name] = { type: base, default: s.default, description: s.description ?? '' };
  }
  for (const name of Object.keys(pkg.parts)) {
    if (Object.hasOwn(pkg.exports, name)) errors.push(`"${name}" is both an export and a part`);
  }
  for (const [name, file] of Object.entries(pkg.workflows)) {
    if (!/^[\w.-]+$/.test(name)) errors.push(`workflow "${name}": a name is letters, digits, ".", "-" and "_"`);
    if (typeof file !== 'string' || !/^(\.\/)?[\w.-]+(\/[\w.-]+)*\.ya?ml$/.test(file) || file.split('/').includes('..')) {
      errors.push(`workflow ${name}: ${JSON.stringify(file)} is not a .yml file inside the package`);
    }
  }
  if (pkg.changelog !== null && (typeof pkg.changelog !== 'string' || !/^(\.\/)?[\w.-]+(\/[\w.-]+)*$/.test(pkg.changelog) || pkg.changelog.replace(/^\.\//, '').split('/').some((p) => p === '.' || p === '..' || p === '.git'))) {
    errors.push(`changelog: ${JSON.stringify(pkg.changelog)} is not a file inside the package`);
  }
  if (errors.length) throw new Error(`${pkg.name}: ${errors.join('; ')}`);
  return pkg;
}

/** Every skill of a package: name -> { dir, role }. */
export function skillsOf(manifest) {
  return {
    ...Object.fromEntries(Object.entries(manifest.exports).map(([n, d]) => [n, { dir: d, role: 'entry' }])),
    ...Object.fromEntries(Object.entries(manifest.parts).map(([n, d]) => [n, { dir: d, role: 'part' }])),
  };
}

/** Overlay a consumer extension on a manifest: maps merge key by key, everything else is replaced. */
export function mergeManifest(base, ext) {
  const out = { ...base, ...ext };
  for (const k of ['exports', 'parts', 'params', 'dependencies', 'tools', 'workflows']) {
    if (base[k] || ext[k]) out[k] = { ...(base[k] ?? {}), ...(ext[k] ?? {}) };
  }
  return out;
}

/**
 * A registry entry, resolved to one manifest. An entry either is a manifest,
 * or has `versions`: blocks, oldest first, each holding from its `from`
 * commit onward until a later block's `from`. `choose(blocks)` picks the block
 * for the commit being used (it needs git history, so the resolver supplies it).
 */
export function registryManifest(entry, choose) {
  if (!Array.isArray(entry.versions)) return { raw: entry, version: null };
  if (entry.versions.length === 0) throw new Error('registry entry has an empty versions list');
  const block = entry.versions.length === 1 || !choose ? entry.versions.at(-1) : choose(entry.versions);
  const { versions, ...top } = entry;
  const { from, ...fields } = block;
  return { raw: { ...top, ...fields }, version: from ?? null };
}

/**
 * Find a package's manifest. Precedence:
 *   1. the package's own skill-solidly.yml: upstream knows its package best;
 *   2. otherwise, for a repo's root package, the registry entry (versioned);
 * then the consumer's `extensions` entry for it, if any, is overlaid on top:
 * the consumer has the last word in its own repo.
 */
export function loadPackageManifest(dir, repo, subdir, extensions = {}, chooseVersion = null) {
  const fallbackName = subdir ? subdir.split('/').pop() : repo.split('/')[1];
  let raw = {};
  let source = 'none';
  let version = null;
  const own = join(dir, MANIFEST);
  const entry = join(registryDir(), `${repo}.yml`);
  if (existsSync(own)) {
    raw = readYaml(own);
    source = 'package';
  } else if (!subdir && existsSync(entry)) {
    ({ raw, version } = registryManifest(readYaml(entry), chooseVersion));
    source = 'registry';
  }
  const ext = extensions[subdir ? `${repo}/${subdir}` : repo];
  if (ext) {
    raw = mergeManifest(raw, ext);
    source = source === 'none' ? 'consumer extension' : `${source} + consumer extension`;
  }
  return { source, version, manifest: normalizePackage(raw, fallbackName) };
}

/** Read the consumer manifest at the repo root. */
export function loadConsumer(root) {
  const path = join(root, MANIFEST);
  if (!existsSync(path)) throw new Error(`no ${MANIFEST} in ${root}; run "skill-solidly init" first`);
  const raw = readYaml(path);
  const targets = raw.targets ?? ['claude'];
  for (const t of targets) {
    if (!TARGETS[t]) throw new Error(`unknown target "${t}"; supported: ${Object.keys(TARGETS).join(', ')}`);
  }
  return {
    targets,
    dependencies: raw.dependencies ?? {},
    enable: (raw.enable ?? []).map(normalizeEnable),
    args: raw.args ?? {},
    settings: raw.settings ?? {},
    pins: Object.fromEntries(Object.entries(raw.pins ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    extensions: Object.fromEntries(Object.entries(raw.extensions ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    context: normalizeContext(raw.context ?? {}),
    workflows: normalizeWorkflows(raw.workflows ?? {}),
  };
}

/**
 * Vendored workflows: `{ "alias:workflow": ".github/workflows/<file>.yml" }`.
 * sync renders the package's workflow into that file in the consumer repo, so
 * it runs from the consumer's own code: no cross-repo `uses:`.
 */
function normalizeWorkflows(raw) {
  const out = {};
  const seen = new Map();
  for (const [key, path] of Object.entries(raw)) {
    if (!/^[\w.-]+:[\w.-]+$/.test(key)) throw new Error(`workflows: expected "alias:workflow", got ${JSON.stringify(key)}`);
    if (typeof path !== 'string' || !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)) {
      throw new Error(`workflows ${key}: the file must be .github/workflows/<name>.yml, got ${JSON.stringify(path)}`);
    }
    if (seen.has(path)) throw new Error(`workflows ${key}: ${path} is already the file for ${seen.get(path)}`);
    seen.set(path, key);
    out[key] = path;
  }
  return out;
}

/**
 * An enabled skill: `alias:skill`, or an object that also shapes the agent's
 * surface: `as` (its name on the menu), `description` (what the model reads to
 * decide when to use it), `invocation` (auto, or explicit: only when called by
 * name), `allow_part` (opt in to putting a building block on the menu), and
 * `claude` (how Claude Code gets the shared wrapper: `link`, a symlink to it, or
 * `import`, its own file that imports it with @ and has room for Claude-only
 * instructions).
 */
function normalizeEnable(entry, i) {
  const e = typeof entry === 'string' ? { skill: entry } : entry ?? {};
  const m = /^([\w.-]+):([\w.-]+)$/.exec(e.skill ?? '');
  if (!m) throw new Error(`enable[${i}]: expected "alias:skill", got ${JSON.stringify(entry)}`);
  const invocation = e.invocation ?? 'auto';
  if (!['auto', 'explicit'].includes(invocation)) throw new Error(`enable ${e.skill}: invocation must be auto or explicit`);
  const claude = e.claude ?? 'link';
  if (!['link', 'import'].includes(claude)) throw new Error(`enable ${e.skill}: claude must be link or import`);
  if (e.as !== undefined && !/^[a-z0-9][a-z0-9-]*$/.test(e.as)) throw new Error(`enable ${e.skill}: "as" must be lowercase letters, digits and hyphens`);
  return {
    key: e.skill,
    alias: m[1],
    skill: m[2],
    as: e.as ?? m[2],
    description: e.description,
    invocation,
    allowPart: e.allow_part === true,
    claude,
  };
}

/**
 * Consumer context: `{ "alias:export": [{ file, when }] }`. `file` is a local
 * path or a package reference; `when` says when the skill should read it, so
 * it is loaded only when relevant instead of on every run.
 */
function normalizeContext(raw) {
  const out = {};
  for (const [key, list] of Object.entries(raw)) {
    out[key] = (Array.isArray(list) ? list : [list]).map((e, i) => {
      if (!e || typeof e.file !== 'string' || typeof e.when !== 'string' || !e.when.trim()) {
        throw new Error(`context ${key}[${i}]: needs "file" and "when"`);
      }
      parseRef(e.file);
      return { file: e.file, when: e.when.trim() };
    });
  }
  return out;
}

/**
 * Where each agent reads project skills. Only targets verified against each
 * agent's own docs belong here; add others once verified.
 */
export const TARGETS = {
  claude: '.claude/skills',
  codex: '.agents/skills',
};

/** Parse a SKILL.md's YAML frontmatter. */
export function skillFrontmatter(path) {
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  const m = /^---\n([\s\S]*?)\n---/.exec(text);
  return m ? YAML.parse(m[1]) ?? {} : {};
}
