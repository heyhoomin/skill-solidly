// Resolution: walk the dependency graph from the consumer's manifest, pick one
// commit per repo, check each repo out once as a flat sibling submodule, and
// find the packages inside them.
//
// A repo can hold several packages (one per directory with a skill-solidly.yml,
// like a skills monorepo); they share its checkout and its commit. Edges come
// from a package manifest's `dependencies` (always followed) and its skill/file
// params (the consumer's argument or shared setting if given, else the
// default). A default the consumer replaced is never fetched.
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import { ensureSubmodule, isAncestor, isSha, resolveRemoteRef } from './git.mjs';
import {
  loadConsumer,
  loadPackageManifest,
  MANIFEST,
  PACKAGES_DIR,
  parseRef,
  skillsOf,
} from './manifest.mjs';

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

const pkgKey = (repo, subdir) => `${repo}//${subdir}`;

/**
 * The consumer's own repo, as the "repo" of a local package: one declared in
 * the consumer's own tree (`dependencies: { x: ./path }`). It has no checkout
 * and no commit of its own: it is whatever the consumer has checked out.
 */
export const LOCAL = '(local)';

/** A skill directory inside a package; `.` is the package's own directory. */
export const under = (base, dir) => (!dir || dir === '.' ? base : `${base}/${dir.replace(/^\.\//, '')}`);

/** Join a path inside a repo and refuse to leave it. */
function inRepo(base, rel, what) {
  const p = posix.normalize(posix.join(base, rel));
  if (p === '..' || p.startsWith('../') || posix.isAbsolute(p)) throw new Error(`${what}: ${rel} leaves its repo`);
  return p === '.' ? '' : p;
}

/**
 * Resolve the graph. With `fetch: false` nothing is checked out: every repo
 * must already be present, at the commits recorded by the last sync (`check`).
 */
export function resolveGraph(root, { fetch = true, previous = null, log = () => {} } = {}) {
  const consumer = loadConsumer(root);
  const dirs = new Map(Object.entries(previous?.dirs ?? {}));
  const checkouts = new Map(); // repo -> { repo, sha, dir }
  const packages = new Map(); // key -> { key, repo, subdir, path, manifest, source }
  const aliasToKey = {};

  // Every checkout is named <owner>-<repo>: predictable, and two repos with
  // the same name (say, two "skills" repos) can never collide.
  const dirFor = (repo) => {
    if (dirs.has(repo)) return dirs.get(repo);
    const dir = `${PACKAGES_DIR}/${repo.replace('/', '-')}`;
    dirs.set(repo, dir);
    return dir;
  };

  const recorded = new Map(Object.entries(previous?.checkouts ?? {}).map(([repo, c]) => [repo, c.sha]));
  const shaCache = new Map();
  const shaOf = (repo, ref) => {
    const key = `${repo}#${ref}`;
    if (!shaCache.has(key)) {
      shaCache.set(key, fetch || isSha(ref) ? resolveRemoteRef(repo, ref) : recorded.get(repo) ?? ref);
    }
    return shaCache.get(key);
  };

  /** The package that owns `path` inside a checked-out repo: nearest directory with a manifest. */
  const owningSubdir = (repo, path, exact) => {
    const dir = join(root, dirFor(repo));
    if (exact) return path;
    let p = path;
    while (p) {
      if (existsSync(join(dir, p, MANIFEST))) return p;
      p = posix.dirname(p) === '.' ? '' : posix.dirname(p);
    }
    return '';
  };

  let repoWants = new Map();
  let pkgWants = [];
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    repoWants = new Map();
    pkgWants = [];
    const wantRepo = (repo, ref, requester) => {
      if (!repoWants.has(repo)) repoWants.set(repo, []);
      repoWants.get(repo).push({ sha: shaOf(repo, ref), ref, requester });
    };
    // A package is wanted either exactly (a dependency) or as the owner of a path (a skill or file).
    const wantPkg = (repo, path, exact, requester) => pkgWants.push({ repo, path, exact, requester });

    for (const [alias, ref] of Object.entries(consumer.dependencies)) {
      const r = parseRef(ref);
      if (r.local) {
        wantPkg(LOCAL, localPath(r.local, `dependency ${alias}`), true, `(consumer) ${alias}`);
        continue;
      }
      if (!r.repo) throw new Error(`dependency ${alias}: must be owner/repo[/dir]#ref or ./path, not ${ref}`);
      wantRepo(r.repo, r.ref, `(consumer) ${alias}`);
      wantPkg(r.repo, r.path, true, `(consumer) ${alias}`);
    }
    for (const [key, entries] of Object.entries(consumer.context)) {
      for (const e of entries) {
        const r = parseRef(e.file);
        if (r.repo) wantRepo(r.repo, r.ref, `(consumer) context for ${key}`);
      }
    }
    for (const pkg of packages.values()) {
      const name = pkg.manifest.name;
      for (const [alias, ref] of Object.entries(pkg.manifest.dependencies)) {
        const r = parseRef(ref);
        if (r.repo) {
          wantRepo(r.repo, r.ref, `${name} (dependency ${alias})`);
          wantPkg(r.repo, r.path, true, `${name} (dependency ${alias})`);
        } else if (r.local) {
          if (pkg.repo !== LOCAL) wantRepo(pkg.repo, checkouts.get(pkg.repo).sha, `${name} (dependency ${alias})`);
          wantPkg(pkg.repo, inRepo(pkg.subdir, r.local, `${name} dependency ${alias}`), true, `${name} (dependency ${alias})`);
        } else throw new Error(`${name}: dependency ${alias} must be a repo or relative reference`);
      }
      const params = effectiveParams(pkg.manifest, argsFor(consumer, pkg, aliasToKey), consumer.settings);
      for (const [param, p] of Object.entries(params)) {
        if (!isRefType(p.type) || p.value === undefined || p.value === null) continue;
        const who = `${name}.${param} (${p.source})`;
        for (const v of asList(p.type, p.value)) {
          const r = parseRef(v);
          if (r.repo) {
            wantRepo(r.repo, r.ref, who);
            wantPkg(r.repo, r.path, false, who);
          } else if (r.local && p.source === 'default') {
            // A package's own relative reference: same repo, same commit.
            if (pkg.repo !== LOCAL) wantRepo(pkg.repo, checkouts.get(pkg.repo).sha, who);
            wantPkg(pkg.repo, inRepo(pkg.subdir, r.local, who), false, who);
          }
          // Consumer-local paths and alias:skill references need nothing fetched.
        }
      }
    }

    // Pick each repo's commit and check it out.
    let changed = false;
    for (const repo of [...checkouts.keys()]) {
      if (!repoWants.has(repo)) {
        checkouts.delete(repo);
        changed = true;
      }
    }
    for (const [repo, list] of repoWants) {
      const sha = fetch || !recorded.has(repo)
        ? choose(root, repo, list, consumer, dirFor(repo), fetch)
        : recorded.get(repo);
      const cur = checkouts.get(repo);
      if (cur && cur.sha === sha) continue;
      const dir = dirFor(repo);
      if (fetch) {
        log(`fetch ${repo} @ ${sha.slice(0, 12)} -> ${dir}`);
        ensureSubmodule(root, dir, repo, sha);
      } else if (!existsSync(join(root, dir))) {
        throw new Error(`${repo} is not checked out at ${dir}; run "skill-solidly sync --frozen"`);
      }
      checkouts.set(repo, { repo, sha, dir });
      changed = true;
    }

    // Find the wanted packages inside the checkouts.
    const next = new Map();
    for (const w of pkgWants) {
      if (w.repo === LOCAL) {
        // A local package is read from the consumer's own tree, every pass.
        const subdir = w.exact ? w.path : owningLocal(root, w.path);
        if (subdir === null) continue; // a plain file or skill, owned by no package
        const key = pkgKey(LOCAL, subdir);
        w.key = key;
        if (next.has(key)) continue;
        if (!existsSync(join(root, subdir, MANIFEST))) {
          throw new Error(`${w.requester}: ./${subdir} has no ${MANIFEST}`);
        }
        const { manifest, source } = loadPackageManifest(join(root, subdir), LOCAL, subdir, {});
        next.set(key, { key, repo: LOCAL, subdir, path: subdir, sha: null, manifest, source: `local ${source}`, version: null });
        continue;
      }
      if (!checkouts.has(w.repo)) continue;
      const subdir = owningSubdir(w.repo, w.path, w.exact);
      const key = pkgKey(w.repo, subdir);
      w.key = key;
      if (next.has(key)) continue;
      const prev = packages.get(key);
      const checkout = checkouts.get(w.repo);
      if (prev && prev.sha === checkout.sha) {
        next.set(key, prev);
        continue;
      }
      const path = subdir ? `${checkout.dir}/${subdir}` : checkout.dir;
      if (w.exact && subdir && !existsSync(join(root, path, MANIFEST))) {
        throw new Error(`${w.requester}: ${w.repo}/${subdir} has no ${MANIFEST}`);
      }
      const chooseVersion = (blocks) => {
        // Offline, reuse the block the last sync chose for this package.
        const was = Object.values(previous?.packages ?? {}).find((p) => p.repo === w.repo && (p.subdir ?? '') === subdir)?.registryVersion;
        if (!fetch) return blocks.find((b) => b.from === was) ?? blocks.at(-1);
        const sub = join(root, checkout.dir);
        const fits = blocks.filter((b) => !b.from || b.from === checkout.sha || isAncestor(sub, w.repo, b.from, checkout.sha));
        return fits.at(-1) ?? blocks[0];
      };
      const { manifest, source, version } = loadPackageManifest(join(root, path), w.repo, subdir, consumer.extensions, chooseVersion);
      next.set(key, { key, repo: w.repo, subdir, path, sha: checkout.sha, manifest, source, version });
    }
    if ([...next.keys()].sort().join() !== [...packages.keys()].sort().join()) changed = true;
    packages.clear();
    for (const [k, v] of next) packages.set(k, v);
    for (const [alias, ref] of Object.entries(consumer.dependencies)) {
      const r = parseRef(ref);
      aliasToKey[alias] = r.local ? pkgKey(LOCAL, localPath(r.local)) : pkgKey(r.repo, r.path);
    }

    if (!changed) return finish(root, consumer, checkouts, packages, repoWants, pkgWants, aliasToKey, dirs);
  }
  throw new Error(`resolution did not settle after ${MAX_PASSES} passes`);
}

/** A consumer-relative path, normalized, that stays inside the repo. */
function localPath(rel, what = rel) {
  const p = inRepo('', rel, what);
  if (p === '') throw new Error(`${what}: the repo root is the consumer, not a package`);
  return p;
}

/**
 * The local package owning `path`: the nearest directory with a manifest,
 * stopping below the root (the root's skill-solidly.yml is the consumer's),
 * or null when none owns it.
 */
function owningLocal(root, path) {
  let p = path;
  while (p) {
    if (existsSync(join(root, p, MANIFEST))) return p;
    p = posix.dirname(p) === '.' ? '' : posix.dirname(p);
  }
  return null;
}

/**
 * Which `args` entry a package reads: its consumer alias's, else its name's.
 * An empty alias entry (`filer:` with nothing under it) gives nothing, so the
 * name's entry is read, as before. One place, so the arguments a package gets
 * and the check that every entry reaches a package agree.
 */
function argsKeyFor(consumer, pkg, aliasToKey) {
  const alias = Object.keys(aliasToKey).find((a) => aliasToKey[a] === pkg.key);
  if (alias && consumer.args[alias] != null) return alias;
  return Object.hasOwn(consumer.args, pkg.manifest.name) ? pkg.manifest.name : null;
}

function argsFor(consumer, pkg, aliasToKey) {
  const key = argsKeyFor(consumer, pkg, aliasToKey);
  return key === null ? undefined : consumer.args[key];
}

/**
 * What a repo was asked for: every literal ref, and the consumer's pin. `sync`
 * records it with the checkout, so an offline `check` can tell that the
 * manifests changed what they ask for, which the recorded commit can't show.
 */
export function requestedOf(wants, pin) {
  const refs = [...new Set(wants.map((w) => w.ref))].sort();
  return pin ? [...refs, `pins: ${pin}`] : refs;
}

function choose(root, repo, list, consumer, dir, fetch) {
  if (consumer.pins[repo]) return isSha(consumer.pins[repo]) ? consumer.pins[repo] : resolveRemoteRef(repo, consumer.pins[repo]);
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
  throw new Error(`${repo} is wanted at diverged commits:\n${who}\nPin one in skill-solidly.yml:\npins:\n  ${repo}: <sha>`);
}

function finish(root, consumer, checkouts, packages, repoWants, pkgWants, aliasToKey, dirs) {
  const errors = [];
  const byName = new Map();
  for (const pkg of packages.values()) {
    if (byName.has(pkg.manifest.name)) {
      throw new Error(`two packages are named "${pkg.manifest.name}": ${byName.get(pkg.manifest.name).key} and ${pkg.key}`);
    }
    byName.set(pkg.manifest.name, pkg);
  }
  const pkgOfAlias = (alias) => (aliasToKey[alias] ? packages.get(aliasToKey[alias]) : byName.get(alias));

  /** A skill of a package by `alias:skill`, or null. */
  const namedSkill = (alias, skill) => {
    const pkg = pkgOfAlias(alias);
    const s = pkg && skillsOf(pkg.manifest)[skill];
    return s ? { pkg, ...s, path: under(pkg.path, s.dir) } : null;
  };

  const pathOf = (ref, owner, source, what) => {
    const r = parseRef(ref);
    if (r.alias) {
      const s = namedSkill(r.alias, r.skill);
      if (!s) throw new Error(`${what}: no skill "${r.skill}" in a package named "${r.alias}"`);
      return s.path;
    }
    if (r.local) {
      if (source !== 'default') return r.local.replace(/^\.\//, '');
      // A package's own relative default: inside its repo (for a local package, the consumer's).
      const inside = inRepo(owner.subdir, r.local, what);
      return owner.repo === LOCAL ? inside : `${checkouts.get(owner.repo).dir}/${inside}`.replace(/\/$/, '');
    }
    const checkout = checkouts.get(r.repo);
    if (r.path) return `${checkout.dir}/${r.path}`;
    const rootPkg = packages.get(pkgKey(r.repo, ''));
    const skills = Object.values(skillsOf(rootPkg.manifest));
    if (skills.length !== 1) throw new Error(`${what}: name a path; ${r.repo} has ${skills.length} skills, so "its only skill" is ambiguous`);
    return under(checkout.dir, skills[0].dir);
  };

  const bindings = {};
  const sources = {};
  for (const pkg of packages.values()) {
    const name = pkg.manifest.name;
    const params = effectiveParams(pkg.manifest, argsFor(consumer, pkg, aliasToKey), consumer.settings);
    sources[name] = Object.fromEntries(Object.entries(params).map(([n, p]) => [n, p.source]));
    const out = {};
    for (const [param, p] of Object.entries(params)) {
      if (p.value === undefined) {
        errors.push(`${name}.${param} has no default and no argument`);
        continue;
      }
      if (p.value === null) {
        out[param] = null; // optional and unset: the skill uses its own default behaviour
        continue;
      }
      const problem = checkValue(p.type, p.value);
      if (problem) {
        const hint = p.source === 'shared setting' ? ` (from the shared setting "${param}"; give ${name} its own value under args)` : '';
        errors.push(`${name}.${param}: ${problem}${hint}`);
        continue;
      }
      if (isRefType(p.type)) {
        const kind = p.type.includes('file') ? 'file' : 'skill';
        try {
          const items = asList(p.type, p.value).map((v) => ({ [kind]: pathOf(v, pkg, p.source, `${name}.${param}`) }));
          out[param] = p.type.startsWith('list<') ? items : items[0];
        } catch (err) {
          errors.push(err.message);
        }
      } else {
        out[param] = p.value;
      }
    }
    bindings[name] = out;
  }

  // The agent's surface: only what the consumer enabled, parts only on opt-in.
  const surface = [];
  const names = new Set();
  for (const e of consumer.enable) {
    const s = namedSkill(e.alias, e.skill);
    if (!pkgOfAlias(e.alias)) errors.push(`enable ${e.key}: no dependency named "${e.alias}"`);
    else if (!s) errors.push(`enable ${e.key}: ${pkgOfAlias(e.alias).manifest.name} has no skill "${e.skill}"`);
    else if (s.role === 'part' && !e.allowPart) {
      errors.push(`enable ${e.key}: "${e.skill}" is a building block (a part), not an entry point; add allow_part: true to put it on the agent's menu anyway`);
    } else if (names.has(e.as)) errors.push(`enable ${e.key}: another enabled skill is already named "${e.as}"; give one of them "as"`);
    else {
      names.add(e.as);
      surface.push({ ...e, package: s.pkg.manifest.name, packagePath: s.pkg.path, skillDir: s.path, role: s.role });
    }
  }

  const declared = new Set([...packages.values()].flatMap((pkg) => Object.keys(pkg.manifest.params)));
  for (const name of Object.keys(consumer.settings)) {
    if (!declared.has(name)) errors.push(`setting "${name}": no package has a param by that name`);
  }

  // Every argument reaches a param: one no package reads would silently do nothing.
  errors.push(...unusedArgs(consumer, packages, aliasToKey, pkgOfAlias));

  // Context: extra reading for a skill, keyed by the skill's directory.
  const context = {};
  for (const [key, entries] of Object.entries(consumer.context)) {
    const [alias, skill] = String(key).split(':');
    const s = namedSkill(alias, skill);
    if (!s) {
      errors.push(`context ${key}: no skill "${skill}" in a package named "${alias}"`);
      continue;
    }
    context[s.path] = entries.map((e) => {
      const r = parseRef(e.file);
      const file = r.local ? r.local.replace(/^\.\//, '') : `${checkouts.get(r.repo).dir}/${r.path}`.replace(/\/$/, '');
      return { file, when: e.when };
    });
  }
  // Vendored workflows: output file -> the package's template it is rendered from.
  const workflows = {};
  for (const [key, file] of Object.entries(consumer.workflows)) {
    const [alias, name] = key.split(':');
    const pkg = pkgOfAlias(alias);
    if (!pkg) errors.push(`workflows ${key}: no dependency named "${alias}"`);
    else if (!Object.hasOwn(pkg.manifest.workflows, name)) {
      const has = Object.keys(pkg.manifest.workflows);
      errors.push(`workflows ${key}: ${pkg.manifest.name} has no workflow "${name}" (it has ${has.length ? has.join(', ') : 'none'})`);
    } else workflows[file] = { package: pkg.manifest.name, workflow: name, template: under(pkg.path, pkg.manifest.workflows[name]) };
  }
  if (errors.length) throw new Error(errors.join('\n'));

  const out = {};
  for (const pkg of packages.values()) {
    if (pkg.repo === LOCAL) {
      out[pkg.manifest.name] = {
        local: true,
        path: pkg.path,
        manifest: pkg.source,
        requestedBy: [...new Set(pkgWants.filter((w) => w.key === pkg.key).map((w) => w.requester))],
      };
      continue;
    }
    out[pkg.manifest.name] = {
      repo: pkg.repo,
      ...(pkg.subdir ? { subdir: pkg.subdir } : {}),
      sha: pkg.sha,
      path: pkg.path,
      manifest: pkg.source,
      ...(pkg.version ? { registryVersion: pkg.version } : {}),
      requestedBy: [...new Set(pkgWants.filter((w) => w.key === pkg.key).map((w) => w.requester))],
    };
  }
  const checkoutsOut = {};
  for (const c of checkouts.values()) {
    checkoutsOut[c.repo] = {
      sha: c.sha,
      path: c.dir,
      requested: requestedOf(repoWants.get(c.repo), consumer.pins[c.repo]),
      requestedBy: [...new Set(repoWants.get(c.repo).map((w) => w.requester))],
    };
  }
  return {
    consumer,
    packages,
    byName,
    surface,
    resolved: {
      version: 1,
      checkouts: checkoutsOut,
      packages: out,
      bindings,
      sources,
      context,
      workflows: Object.fromEntries(Object.entries(workflows).sort(([a], [b]) => a.localeCompare(b))),
      dirs: Object.fromEntries([...dirs].filter(([repo]) => checkouts.has(repo))),
    },
  };
}

/** Errors for `args` entries no package reads, and arguments for params a package doesn't declare. */
function unusedArgs(consumer, packages, aliasToKey, pkgOfAlias) {
  const errors = [];
  const readers = new Map(); // args key -> packages that read it
  for (const pkg of packages.values()) {
    const key = argsKeyFor(consumer, pkg, aliasToKey);
    if (key !== null) readers.set(key, [...(readers.get(key) ?? []), pkg]);
  }
  for (const [key, given] of Object.entries(consumer.args)) {
    const pkgs = readers.get(key) ?? [];
    if (pkgs.length === 0) {
      const named = pkgOfAlias(key);
      if (named && given == null) continue; // an empty entry for a known package gives nothing to read
      const via = named && argsKeyFor(consumer, named, aliasToKey);
      if (named && via) errors.push(`args ${key}: ${named.manifest.name} reads its arguments from args ${via}; move these there`);
      else {
        const known = [...new Set([...Object.keys(aliasToKey), ...[...packages.values()].map((p) => p.manifest.name)])].sort();
        errors.push(`args ${key}: no dependency or package named "${key}" (known: ${known.join(', ') || 'none'})`);
      }
      continue;
    }
    if (given === null) continue; // an empty entry (`loop:` with nothing under it)
    if (typeof given !== 'object' || Array.isArray(given)) {
      errors.push(`args ${key}: expected a map of param: value, got ${JSON.stringify(given)}`);
      continue;
    }
    for (const pkg of pkgs) {
      const declared = Object.keys(pkg.manifest.params);
      for (const param of Object.keys(given)) {
        if (Object.hasOwn(pkg.manifest.params, param)) continue;
        errors.push(`args ${key}.${param}: ${pkg.manifest.name} has no param "${param}" (it declares ${declared.length ? declared.join(', ') : 'none'})`);
      }
    }
  }
  return errors;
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
