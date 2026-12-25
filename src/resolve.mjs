// Resolution: walk the dependency graph from the consumer's manifest, pick one
// commit per repo, and check every package out as a flat sibling submodule.
//
// Edges come from two places in a package manifest:
//   - `dependencies`: always fetched;
//   - skill/file params: the consumer's argument if it passed one, else the
//     param's default reference. A default the consumer replaced is never fetched.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ensureSubmodule, isAncestor, isSha, resolveRemoteRef } from './git.mjs';
import { loadConsumer, loadPackageManifest, PACKAGES_DIR, parseRef, preferredDirName } from './manifest.mjs';

const MAX_PASSES = 20;

export function isRefType(type) {
  return /^(skill|file|list<(skill|file)>)$/.test(type);
}

function asList(type, value) {
  return type.startsWith('list<') ? (Array.isArray(value) ? value : [value]) : [value];
}

/**
 * Effective params of a package. For each param, in order: the consumer's
 * argument for this package, the consumer's shared setting of the same name,
 * the package's default. `source` records which one won.
 */
export function effectiveParams(manifest, args, settings = {}) {
  const out = {};
  for (const [name, spec] of Object.entries(manifest.params)) {
    let value = spec.default;
    let source = 'default';
    if (args && Object.hasOwn(args, name)) {
      value = args[name];
      source = 'consumer argument';
    } else if (Object.hasOwn(settings, name)) {
      value = settings[name];
      source = 'shared setting';
    }
    out[name] = { type: spec.type, value, source };
  }
  return out;
}

function argsFor(consumer, alias, name) {
  return consumer.args[alias] ?? consumer.args[name];
}

/**
 * Resolve the graph. With `fetch: false` nothing is checked out and every
 * package must already be present (used by `check`).
 */
export function resolveGraph(root, { fetch = true, previous = null, log = () => {} } = {}) {
  const consumer = loadConsumer(root);
  const aliasByRepo = {};
  const dirs = new Map(Object.entries(previous?.dirs ?? {}));
  const selected = new Map(); // repo -> { repo, sha, dir, manifest, source }

  const dirFor = (repo) => {
    if (dirs.has(repo)) return dirs.get(repo);
    const owner = repo.split('/')[0];
    const name = preferredDirName(repo, consumer.extensions);
    const taken = new Set(dirs.values());
    const dir = `${PACKAGES_DIR}/${taken.has(`${PACKAGES_DIR}/${name}`) ? `${owner}__${name}` : name}`;
    dirs.set(repo, dir);
    return dir;
  };

  // Offline (check), branch and tag names can't be resolved: the commits
  // recorded by the last sync stand in for them.
  const recorded = new Map(Object.values(previous?.packages ?? {}).map((p) => [p.repo, p.sha]));
  const shaCache = new Map();
  const shaOf = (repo, ref) => {
    const key = `${repo}#${ref}`;
    if (!shaCache.has(key)) {
      shaCache.set(key, fetch || isSha(ref) ? resolveRemoteRef(repo, ref) : recorded.get(repo) ?? ref);
    }
    return shaCache.get(key);
  };

  for (const [alias, ref] of Object.entries(consumer.dependencies)) {
    const r = parseRef(ref);
    if (r.local) throw new Error(`dependency ${alias}: a dependency must be a repo reference, not ${ref}`);
    aliasByRepo[r.repo] = alias;
  }

  let reqs = new Map();
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // Recompute every requirement from scratch from what is selected now.
    reqs = new Map();
    const want = (repo, ref, requester) => {
      if (!reqs.has(repo)) reqs.set(repo, []);
      reqs.get(repo).push({ sha: shaOf(repo, ref), ref, requester });
    };
    for (const [alias, ref] of Object.entries(consumer.dependencies)) {
      const r = parseRef(ref);
      want(r.repo, r.ref, `(consumer) ${alias}`);
    }
    for (const [key, entries] of Object.entries(consumer.context)) {
      for (const e of entries) {
        const r = parseRef(e.file);
        if (r.repo) want(r.repo, r.ref, `(consumer) context for ${key}`);
      }
    }
    for (const pkg of selected.values()) {
      if (!reqs.has(pkg.repo)) continue; // no longer required; dropped below
      for (const [alias, ref] of Object.entries(pkg.manifest.dependencies)) {
        const r = parseRef(ref);
        if (r.local) throw new Error(`${pkg.manifest.name}: dependency ${alias} must be a repo reference`);
        want(r.repo, r.ref, `${pkg.manifest.name} (dependency ${alias})`);
      }
      const params = effectiveParams(pkg.manifest, argsFor(consumer, aliasByRepo[pkg.repo], pkg.manifest.name), consumer.settings);
      for (const [name, p] of Object.entries(params)) {
        if (!isRefType(p.type) || p.value === undefined || p.value === null) continue;
        for (const v of asList(p.type, p.value)) {
          const r = parseRef(v);
          if (r.repo) want(r.repo, r.ref, `${pkg.manifest.name}.${name} (${p.source})`);
        }
      }
    }

    let changed = false;
    for (const repo of [...selected.keys()]) {
      if (!reqs.has(repo)) {
        selected.delete(repo);
        changed = true;
      }
    }
    for (const [repo, list] of reqs) {
      const sha = fetch || !recorded.has(repo)
        ? choose(root, repo, list, consumer, dirFor(repo), shaOf, fetch)
        : recorded.get(repo);
      const cur = selected.get(repo);
      if (cur && cur.sha === sha) continue;
      const dir = dirFor(repo);
      if (fetch) {
        log(`fetch ${repo} @ ${sha.slice(0, 12)} -> ${dir}`);
        ensureSubmodule(root, dir, repo, sha);
      } else if (!existsSync(join(root, dir))) {
        throw new Error(`${repo} is not checked out at ${dir}; run "skill-solidly sync --frozen"`);
      }
      const { manifest, source } = loadPackageManifest(join(root, dir), repo, consumer.extensions);
      selected.set(repo, { repo, sha, dir, manifest, source });
      changed = true;
    }
    if (!changed) {
      return finish(root, consumer, selected, reqs, aliasByRepo, dirs);
    }
  }
  throw new Error(`resolution did not settle after ${MAX_PASSES} passes`);
}

function choose(root, repo, list, consumer, dir, shaOf, fetch) {
  if (consumer.pins[repo]) return shaOf(repo, consumer.pins[repo]);
  const shas = [...new Set(list.map((r) => r.sha))];
  if (shas.length === 1) return shas[0];
  if (fetch) {
    // Ancestor rule: one commit that every other requested commit leads to.
    const sub = join(root, dir);
    if (!existsSync(join(sub, '.git'))) ensureSubmodule(root, dir, repo, shas[0]);
    for (const candidate of shas) {
      if (shas.every((s) => s === candidate || isAncestor(sub, repo, s, candidate))) return candidate;
    }
  }
  const who = list.map((r) => `  ${r.requester} wants ${r.ref} (${r.sha.slice(0, 12)})`).join('\n');
  throw new Error(
    `${repo} is wanted at diverged commits:\n${who}\nPin one in skill-solidly.yml:\npins:\n  ${repo}: <sha>`,
  );
}

function finish(root, consumer, selected, reqs, aliasByRepo, dirs) {
  const byName = new Map();
  for (const pkg of selected.values()) {
    if (byName.has(pkg.manifest.name)) {
      throw new Error(`two packages are named "${pkg.manifest.name}": ${byName.get(pkg.manifest.name).repo} and ${pkg.repo}`);
    }
    byName.set(pkg.manifest.name, pkg);
  }
  const pathOf = (ref, type) => {
    const r = parseRef(ref);
    if (r.local) return r.local.replace(/^\.\//, '');
    const pkg = selected.get(r.repo);
    if (r.path) return `${pkg.dir}/${r.path}`;
    const exports = Object.values(pkg.manifest.exports);
    if (exports.length !== 1) {
      throw new Error(`${ref}: name a path; ${r.repo} has ${exports.length} exports, so "its only export" is ambiguous (${type})`);
    }
    return `${pkg.dir}/${exports[0]}`;
  };

  const bindings = {};
  const sources = {};
  const errors = [];
  for (const pkg of selected.values()) {
    const params = effectiveParams(pkg.manifest, argsFor(consumer, aliasByRepo[pkg.repo], pkg.manifest.name), consumer.settings);
    const out = {};
    sources[pkg.manifest.name] = Object.fromEntries(Object.entries(params).map(([n, p]) => [n, p.source]));
    for (const [name, p] of Object.entries(params)) {
      if (p.value === undefined) {
        errors.push(`${pkg.manifest.name}.${name} has no default and no argument`);
        continue;
      }
      if (p.value === null) {
        // An optional param left unset (`default: null`): the skill falls back
        // to its own behaviour.
        out[name] = null;
        continue;
      }
      const problem = checkValue(p.type, p.value);
      if (problem) {
        const hint = p.source === 'shared setting'
          ? ` (from the shared setting "${name}"; give ${pkg.manifest.name} its own value under args)`
          : '';
        errors.push(`${pkg.manifest.name}.${name}: ${problem}${hint}`);
        continue;
      }
      if (isRefType(p.type)) {
        const kind = p.type.includes('file') ? 'file' : 'skill';
        const items = asList(p.type, p.value).map((v) => ({ [kind]: pathOf(v, p.type) }));
        out[name] = p.type.startsWith('list<') ? items : items[0];
      } else {
        out[name] = p.value;
      }
    }
    bindings[pkg.manifest.name] = out;
  }
  for (const entry of consumer.enable) {
    const [alias, exp] = String(entry).split(':');
    const repo = Object.keys(aliasByRepo).find((r) => aliasByRepo[r] === alias);
    const pkg = repo ? selected.get(repo) : byName.get(alias);
    if (!pkg) errors.push(`enable ${entry}: no dependency named "${alias}"`);
    else if (!pkg.manifest.exports[exp]) errors.push(`enable ${entry}: ${pkg.manifest.name} has no export "${exp}"`);
  }
  // A shared setting no package declares is almost always a typo.
  const declared = new Set([...selected.values()].flatMap((pkg) => Object.keys(pkg.manifest.params)));
  for (const name of Object.keys(consumer.settings)) {
    if (!declared.has(name)) errors.push(`setting "${name}": no package has a param by that name`);
  }

  // Context: extra reading a consumer attaches to a skill, keyed by the
  // skill's directory so any skill (an export or a bound one) can find it.
  const context = {};
  for (const [key, entries] of Object.entries(consumer.context)) {
    const skillDir = skillDirFor(key, selected, byName, aliasByRepo, errors);
    if (!skillDir) continue;
    context[skillDir] = entries.map((e) => {
      const r = parseRef(e.file);
      const file = r.local ? r.local.replace(/^\.\//, '') : `${selected.get(r.repo).dir}/${r.path ?? ''}`.replace(/\/$/, '');
      return { file, when: e.when };
    });
  }
  if (errors.length) throw new Error(errors.join('\n'));

  const packages = {};
  for (const pkg of selected.values()) {
    packages[pkg.manifest.name] = {
      repo: pkg.repo,
      sha: pkg.sha,
      path: pkg.dir,
      manifest: pkg.source,
      requestedBy: reqs.get(pkg.repo).map((r) => r.requester),
    };
  }
  return {
    consumer,
    selected,
    byName,
    aliasByRepo,
    resolved: {
      version: 1,
      packages,
      bindings,
      sources,
      context,
      dirs: Object.fromEntries([...dirs].filter(([repo]) => selected.has(repo))),
    },
  };
}

function checkValue(type, value) {
  const list = type.startsWith('list<');
  const inner = list ? type.slice(5, -1) : type;
  if (list && !Array.isArray(value)) return `expected a list, got ${JSON.stringify(value)}`;
  for (const v of list ? value : [value]) {
    if (inner === 'int' && !Number.isInteger(v)) return `expected an integer, got ${JSON.stringify(v)}`;
    if (inner === 'bool' && typeof v !== 'boolean') return `expected true or false, got ${JSON.stringify(v)}`;
    if (inner === 'string' && typeof v !== 'string') return `expected a string, got ${JSON.stringify(v)}`;
    if (inner.startsWith('enum[')) {
      const options = inner.slice(5, -1).split(',').map((s) => s.trim());
      if (!options.includes(v)) return `"${v}" is not one of ${options.join(', ')}`;
    }
    if ((inner === 'skill' || inner === 'file') && typeof v !== 'string') return `expected a reference, got ${JSON.stringify(v)}`;
  }
  return null;
}

/** `alias:export` or `package:export` to that export's skill directory. */
export function skillDirFor(key, selected, byName, aliasByRepo, errors) {
  const [alias, exp] = String(key).split(':');
  const repo = Object.keys(aliasByRepo).find((r) => aliasByRepo[r] === alias);
  const pkg = repo ? selected.get(repo) : byName.get(alias);
  if (!pkg || !exp || !pkg.manifest.exports[exp]) {
    errors.push(`context ${key}: no export "${exp}" in a package named "${alias}"`);
    return null;
  }
  return `${pkg.dir}/${pkg.manifest.exports[exp]}`;
}
