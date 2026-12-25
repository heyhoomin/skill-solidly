// Manifests: `skill-solidly.yml` at a package's or a consumer's root, plus
// registry entries for upstream repos that ship none.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

export const MANIFEST = 'skill-solidly.yml';
export const PACKAGES_DIR = 'third_party/agent-skills';
export const STATE_DIR = '.skill-solidly';
export const RESOLVED = `${STATE_DIR}/resolved.json`;

const here = dirname(fileURLToPath(import.meta.url));
export const registryDir = () => process.env.SKILL_SOLIDLY_REGISTRY ?? join(here, '..', 'registry');

export function readYaml(path) {
  return YAML.parse(readFileSync(path, 'utf8')) ?? {};
}

/**
 * Parse a reference. Forms:
 *   owner/repo#ref               a package (its only export, when a skill is expected)
 *   owner/repo/some/dir#ref      a directory inside a package
 *   ./some/dir                   a path in the consumer repo
 */
export function parseRef(ref) {
  if (typeof ref !== 'string' || ref.length === 0) throw new Error(`bad reference: ${JSON.stringify(ref)}`);
  if (ref.startsWith('./') || ref.startsWith('../')) return { local: ref.replace(/\/$/, '') };
  const m = /^([\w.-]+)\/([\w.-]+)((?:\/[^#]+)?)#(.+)$/.exec(ref);
  if (!m) throw new Error(`bad reference "${ref}": expected owner/repo[/path]#ref or ./path`);
  const [, owner, name, path, version] = m;
  return { repo: `${owner}/${name}`.toLowerCase(), path: path.replace(/^\//, '').replace(/\/$/, '') || null, ref: version };
}

const PARAM_TYPES = /^(string|int|bool|skill|file|enum\[[^\]]+\]|list<(string|skill|file|enum\[[^\]]+\])>)$/;

/** Validate and normalize a package manifest (the package-side fields only). */
export function normalizePackage(raw, fallbackName) {
  const errors = [];
  const pkg = {
    name: raw.name ?? fallbackName,
    description: raw.description ?? '',
    exports: raw.exports ?? {},
    params: {},
    dependencies: raw.dependencies ?? {},
    peers: raw.peers ?? [],
    tools: raw.tools ?? {},
    capabilities: raw.capabilities ?? [],
  };
  for (const [name, spec] of Object.entries(raw.params ?? {})) {
    const s = typeof spec === 'object' && spec !== null ? spec : { type: 'string', default: spec };
    const type = String(s.type ?? 'string').replace(/\s+/g, ' ');
    // Interface-typed skills (skill<reviewer@^1>) are reserved: accepted, not checked yet.
    const base = type.replace(/<[\w-]+@[^>]+>/g, '');
    if (!PARAM_TYPES.test(base.replace(/, /g, ','))) errors.push(`param ${name}: unknown type "${type}"`);
    pkg.params[name] = { type: base, default: s.default, description: s.description ?? '' };
  }
  if (errors.length) throw new Error(`${pkg.name}: ${errors.join('; ')}`);
  return pkg;
}

/** Find a package's manifest: its own file, a consumer extension, or the registry. */
export function loadPackageManifest(dir, repo, extensions = {}) {
  const fallbackName = repo.split('/')[1];
  const own = join(dir, MANIFEST);
  if (existsSync(own)) return { source: 'package', manifest: normalizePackage(readYaml(own), fallbackName) };
  if (extensions[repo]) return { source: 'consumer extension', manifest: normalizePackage(extensions[repo], fallbackName) };
  const entry = join(registryDir(), `${repo}.yml`);
  if (existsSync(entry)) return { source: 'registry', manifest: normalizePackage(readYaml(entry), fallbackName) };
  return { source: 'none', manifest: normalizePackage({}, fallbackName) };
}

/**
 * The directory-friendly name of a repo before it is fetched: the name a
 * consumer extension or registry entry gives it (mattpocock/skills is
 * "mattpocock-skills"), else the repo's own name.
 */
export function preferredDirName(repo, extensions = {}) {
  const ext = extensions[repo]?.name;
  if (ext) return ext;
  const entry = join(registryDir(), `${repo}.yml`);
  if (existsSync(entry)) {
    const name = readYaml(entry).name;
    if (typeof name === 'string' && /^[\w.-]+$/.test(name)) return name;
  }
  return repo.split('/')[1];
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
    enable: raw.enable ?? [],
    args: raw.args ?? {},
    settings: raw.settings ?? {},
    pins: Object.fromEntries(Object.entries(raw.pins ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    extensions: Object.fromEntries(Object.entries(raw.extensions ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    context: normalizeContext(raw.context ?? {}),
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
