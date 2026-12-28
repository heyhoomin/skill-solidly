// The composer's commands: init, sync, sync --frozen, check.
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { git, gitlink, initSubmodules, submodulesUnder } from './git.mjs';
import { loadConsumer, MANIFEST, PACKAGES_DIR, RESOLVED, skillsOf, STATE_DIR, TARGETS } from './manifest.mjs';
import { resolveGraph } from './resolve.mjs';
import { BEGIN, END, hasConsumerNotes, plannedWrappers, sharedSkillsDir } from './wrappers.mjs';
import { isGeneratedWorkflow, plannedWorkflows } from './workflows.mjs';

const readResolved = (root) =>
  existsSync(join(root, RESOLVED)) ? JSON.parse(readFileSync(join(root, RESOLVED), 'utf8')) : null;

const isLink = (full) => {
  try {
    return lstatSync(full).isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Point <path> at <target> with a relative symlink. A folder in the way is
 * replaced only if it is an old copy sync wrote (its SKILL.md has our block);
 * anything else is the consumer's own skill and is never touched.
 */
function writeLink(root, path, target) {
  const full = join(root, path);
  // Through a linked parent folder the link could land on its own target.
  if (resolve(realParent(full), target) === join(realParent(full), basename(full))) {
    throw new Error(`${path} would be a link to itself (is ${dirname(path)} a link?)`);
  }
  if (isLink(full)) {
    if (readlinkSync(full) === target) return;
    rmSync(full);
  } else if (existsSync(full)) {
    const skill = join(full, 'SKILL.md');
    const text = existsSync(skill) ? readFileSync(skill, 'utf8') : '';
    if (!text.includes(BEGIN)) {
      throw new Error(`${path} is a skill skill-solidly did not write; rename it or give the enabled skill another "as"`);
    }
    // Never drop what the consumer wrote: Claude-only notes or extra files.
    if (hasConsumerNotes(text) || readdirSync(full).some((f) => f !== 'SKILL.md')) {
      throw new Error(`${path} has Claude-only notes or files; add "claude: import" to its enable entry to keep them, or move them to ${join(dirname(path), target, 'SKILL.md')}`);
    }
    rmSync(full, { recursive: true, force: true });
  }
  mkdirSync(dirname(full), { recursive: true });
  symlinkSync(target, full, 'dir');
}

/** The real location of a path's parent folder, following links. */
function realParent(full) {
  try {
    return realpathSync(dirname(full));
  } catch {
    return dirname(full);
  }
}

function writeFile(root, path, content) {
  const full = join(root, path);
  // A wrapper that was a link and is now its own file: drop the link, never write through it.
  if (isLink(dirname(full))) rmSync(dirname(full));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

export function init(root) {
  const path = join(root, MANIFEST);
  if (existsSync(path)) return `${MANIFEST} already exists`;
  writeFile(
    root,
    MANIFEST,
    [
      '# skill-solidly consumer manifest',
      'targets: [claude, codex]   # agents to write wrappers for',
      'dependencies: {}           # alias: owner/repo#ref',
      'enable: []                 # alias:skill, or { skill, as, description, invocation: auto|explicit, claude: link|import }',
      'settings: {}               # values every package with a param of that name gets',
      'args: {}                   # alias: { param: value }',
      '',
    ].join('\n'),
  );
  return [
    `wrote ${MANIFEST}; add dependencies, then run "skill-solidly sync".`,
    `Packages are checked out under ${PACKAGES_DIR}/: add ${STATE_DIR}/ to your linters' and formatters' ignore lists.`,
  ].join('\n');
}

/** Resolve, fetch, write resolved.json and wrappers. */
export function sync(root, options = {}) {
  return syncGraph(root, options).resolved;
}

/** sync, returning the resolved graph too (its packages' manifests), for commands built on it. */
export function syncGraph(root, { prune = false, log = console.log } = {}) {
  const previous = readResolved(root);
  const graph = resolveGraph(root, { fetch: true, previous, log });
  const files = plannedWrappers(root, graph);
  const workflows = plannedWorkflows(root, graph.resolved);
  // Never overwrite a workflow the consumer wrote: only one sync wrote.
  for (const path of workflows.keys()) {
    if (existsSync(join(root, path)) && !isGeneratedWorkflow(root, path)) {
      throw new Error(`${path} is a workflow skill-solidly did not write; move it, or give the vendored workflow another file`);
    }
  }

  // Wrappers sync wrote before but no longer plans are removed, if still ours.
  // With one shared skills folder, .claude/skills paths are that folder seen
  // through the link: never remove through it.
  const shared = sharedSkillsDir(root);
  for (const old of previous?.wrappers ?? []) {
    if (shared && old.startsWith(`${TARGETS.claude}/`)) continue;
    // A file whose folder becomes a link is left to writeLink, which keeps notes safe.
    if (files.has(old) || files.get(dirname(old))?.link) continue;
    const full = join(root, old);
    if (isLink(full)) {
      rmSync(full);
      log(`remove ${old}`);
    } else if (existsSync(full) && readFileSync(full, 'utf8').includes(BEGIN)) {
      rmSync(dirname(full), { recursive: true, force: true });
      log(`remove ${old}`);
    }
  }
  for (const [path, want] of files) {
    if (want.link) writeLink(root, path, want.link);
    else writeFile(root, path, want.content);
    log(want.link ? `link ${path} -> ${want.link}` : `write ${path}`);
  }
  for (const old of Object.keys(previous?.workflows ?? {})) {
    if (workflows.has(old) || !isGeneratedWorkflow(root, old)) continue;
    rmSync(join(root, old));
    log(`remove ${old}`);
  }
  for (const [path, content] of workflows) {
    writeFile(root, path, content);
    log(`write ${path}`);
  }
  const resolved = { ...graph.resolved, wrappers: [...files.keys()].sort() };
  writeFile(root, RESOLVED, `${JSON.stringify(resolved, null, 2)}\n`);

  const wanted = new Set(Object.values(resolved.checkouts).map((c) => c.path));
  const orphans = submodulesUnder(root, PACKAGES_DIR).filter((p) => !wanted.has(p));
  for (const path of orphans) {
    if (prune) {
      git(root, ['rm', '-q', '-f', path]);
      rmSync(join(root, '.git', 'modules', path), { recursive: true, force: true });
      log(`prune ${path}`);
    } else {
      log(`orphan ${path} (nothing needs it; run "skill-solidly sync --prune" to remove it)`);
    }
  }
  return { graph, resolved };
}

/** Fetch exactly the recorded gitlinks, change nothing. For CI and session hooks. */
export function syncFrozen(root, { log = console.log } = {}) {
  const resolved = readResolved(root);
  if (!resolved) throw new Error(`no ${RESOLVED}; run "skill-solidly sync" first`);
  const paths = Object.values(resolved.checkouts ?? {}).map((c) => c.path);
  initSubmodules(root, paths);
  log(`initialized ${paths.length} repo checkout(s)`);
  return paths;
}

/**
 * A package's bindings (or one param's), from resolved.json. Read-only and
 * offline, for scripts and CI steps that would rather not parse the file.
 */
export function bindings(root, pkg, param) {
  const resolved = readResolved(root);
  if (!resolved) throw new Error(`no ${RESOLVED}; run "skill-solidly sync"`);
  if (!Object.hasOwn(resolved.bindings ?? {}, pkg)) {
    throw new Error(`no package named "${pkg}" (packages: ${Object.keys(resolved.packages ?? {}).join(', ') || 'none'})`);
  }
  const b = resolved.bindings[pkg];
  if (param === undefined) return b;
  if (!Object.hasOwn(b, param)) throw new Error(`${pkg} has no param "${param}"`);
  return b[param];
}

/** Where a package is installed, relative to the repo root. */
export function packagePath(root, pkg) {
  const resolved = readResolved(root);
  if (!resolved) throw new Error(`no ${RESOLVED}; run "skill-solidly sync"`);
  const p = resolved.packages?.[pkg];
  if (!p) throw new Error(`no package named "${pkg}" (packages: ${Object.keys(resolved.packages ?? {}).join(', ') || 'none'})`);
  return p.path;
}

/** Every inconsistency between the manifests, gitlinks, resolved.json and wrappers. */
export function check(root) {
  const problems = [];
  const resolved = readResolved(root);
  if (!resolved) return [`no ${RESOLVED}; run "skill-solidly sync"`];

  for (const [repo, c] of Object.entries(resolved.checkouts ?? {})) {
    const link = gitlink(root, c.path);
    if (!link) problems.push(`${repo}: ${c.path} is not a submodule`);
    else if (link !== c.sha) problems.push(`${repo}: gitlink ${link.slice(0, 12)} differs from resolved ${c.sha.slice(0, 12)} (a bump that skipped "skill-solidly sync"?)`);
    if (!existsSync(join(root, c.path, '.git'))) problems.push(`${repo}: ${c.path} is not checked out; run "skill-solidly sync --frozen"`);
  }
  const wanted = new Set(Object.values(resolved.checkouts ?? {}).map((c) => c.path));
  for (const path of submodulesUnder(root, PACKAGES_DIR)) {
    if (!wanted.has(path)) problems.push(`${path}: submodule not explained by the dependency graph`);
  }
  if (problems.length) return problems;

  let graph;
  try {
    graph = resolveGraph(root, { fetch: false, previous: resolved });
  } catch (err) {
    return [err.message];
  }
  const fresh = graph.resolved;
  if (
    JSON.stringify(fresh.bindings) !== JSON.stringify(resolved.bindings) ||
    JSON.stringify(fresh.sources) !== JSON.stringify(resolved.sources)
  ) {
    problems.push(`bindings in ${RESOLVED} are stale; run "skill-solidly sync"`);
  }
  // `check` resolves from the recorded commits, so a manifest asking for
  // another commit shows only in what each repo was asked for.
  for (const [repo, c] of Object.entries(fresh.checkouts)) {
    const was = resolved.checkouts?.[repo]?.requested;
    if (!was) problems.push(`${repo}: ${RESOLVED} doesn't record what it was asked for (an older skill-solidly wrote it); run "skill-solidly sync"`);
    else if (JSON.stringify(was) !== JSON.stringify(c.requested)) {
      problems.push(`${repo}: the manifests now ask for ${c.requested.join(', ')}, but ${c.sha.slice(0, 12)} was resolved for ${was.join(', ')}; run "skill-solidly sync"`);
    }
  }
  const freshNames = Object.keys(fresh.packages).sort().join(',');
  if (freshNames !== Object.keys(resolved.packages).sort().join(',')) {
    problems.push(`package set differs from the manifests (${freshNames}); run "skill-solidly sync"`);
  }

  // Every referenced path exists at its pinned commit.
  for (const [pkgName, b] of Object.entries(fresh.bindings)) {
    for (const [param, value] of Object.entries(b)) {
      for (const item of Array.isArray(value) ? value : [value]) {
        const path = item?.skill ?? item?.file;
        if (path && !existsSync(join(root, path))) problems.push(`${pkgName}.${param}: ${path} does not exist`);
        if (item?.skill && !existsSync(join(root, item.skill, 'SKILL.md'))) {
          problems.push(`${pkgName}.${param}: ${item.skill} has no SKILL.md`);
        }
      }
    }
  }
  for (const [skillDir, entries] of Object.entries(fresh.context ?? {})) {
    for (const c of entries) {
      if (!existsSync(join(root, c.file))) problems.push(`context for ${skillDir}: ${c.file} does not exist`);
    }
  }
  if (JSON.stringify(fresh.context ?? {}) !== JSON.stringify(resolved.context ?? {})) {
    problems.push(`context in ${RESOLVED} is stale; run "skill-solidly sync"`);
  }
  for (const pkg of graph.packages.values()) {
    for (const [name, sk] of Object.entries(skillsOf(pkg.manifest))) {
      if (!existsSync(join(root, pkg.path, sk.dir, 'SKILL.md'))) problems.push(`${pkg.manifest.name}: ${sk.role === 'part' ? 'part' : 'export'} ${name} has no ${sk.dir}/SKILL.md`);
    }
    for (const peer of pkg.manifest.peers) problems.push(...checkPeer(root, pkg.manifest.name, peer));
  }

  // Wrappers match what sync would write.
  const planned = plannedWrappers(root, graph);
  for (const [path, want] of planned) {
    const full = join(root, path);
    if (want.link) {
      if (!isLink(full)) problems.push(`${path}: should be a symlink to ${want.link}; run "skill-solidly sync"`);
      else if (readlinkSync(full) !== want.link) problems.push(`${path}: links to ${readlinkSync(full)}, not ${want.link}`);
      else if (!existsSync(join(full, 'SKILL.md'))) problems.push(`${path}: symlink is broken (on Windows, clone with core.symlinks=true)`);
    } else if (!existsSync(full)) problems.push(`${path}: wrapper missing; run "skill-solidly sync"`);
    else if (generatedPart(readFileSync(full, 'utf8')) !== generatedPart(want.content)) problems.push(`${path}: generated block differs from what sync writes`);
  }

  // Vendored workflows match what sync would write, byte for byte.
  if (JSON.stringify(fresh.workflows ?? {}) !== JSON.stringify(resolved.workflows ?? {})) {
    problems.push(`workflows in ${RESOLVED} are stale; run "skill-solidly sync"`);
  }
  let workflows = new Map();
  try {
    workflows = plannedWorkflows(root, fresh);
  } catch (err) {
    problems.push(err.message);
  }
  for (const [path, content] of workflows) {
    const full = join(root, path);
    if (!existsSync(full)) problems.push(`${path}: vendored workflow missing; run "skill-solidly sync"`);
    else if (readFileSync(full, 'utf8') !== content) {
      problems.push(`${path}: differs from what sync writes (edited by hand, or a bump that skipped "skill-solidly sync"?)`);
    }
  }
  return problems;
}

const generatedPart = (text) => text.slice(0, text.indexOf(END) + END.length);

function checkPeer(root, pkgName, peer) {
  if (peer.kind === 'agents-md-section') {
    const files = ['AGENTS.md', 'CLAUDE.md'].map((f) => join(root, f)).filter(existsSync);
    const heading = new RegExp(`^#{1,6}\\s+${peer.section.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'm');
    if (!files.some((f) => heading.test(readFileSync(f, 'utf8')))) {
      return [`${pkgName} needs a "${peer.section}" section in AGENTS.md`];
    }
    return [];
  }
  if (peer.kind === 'file') {
    return existsSync(join(root, peer.path)) ? [] : [`${pkgName} needs the file ${peer.path}`];
  }
  return [`${pkgName}: unknown peer kind "${peer.kind}"`];
}

export { loadConsumer, STATE_DIR };
