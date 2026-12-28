// `skill-solidly bump <alias> [ref]`: move one dependency's pin in the
// consumer's skill-solidly.yml, sync, and show what moved. Like sync it only
// fetches, checks out and writes files; the report reads git history and the
// rendered workflows, never runs package code.
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import YAML from 'yaml';
import { commitRange, DIFF_MAX, fileDiff, isSha, objectType, remoteHasCommit, remoteHead, repoUrl, resolveRemoteRef } from './git.mjs';
import { loadConsumer, MANIFEST, parseRef, RESOLVED } from './manifest.mjs';
import { syncGraph } from './commands.mjs';
import { workflowBody } from './workflows.mjs';

const short = (sha) => (sha ? sha.slice(0, 12) : '(none)');
// A ref given on the command line: a branch, tag or commit name (`+` and
// `@` included, as in `v1.0.0+build` or `release@next`). Never starting with
// "-" or ".", so it can't be read as a git option; no spaces, `#`, `:` or
// `{`, so it stays one plain value in the manifest.
const REF = /^\w[\w./+@-]*$/;

/**
 * Bump `alias` to `ref`. Without `ref`: a dependency on a branch or tag keeps
 * naming it and moves to its newest commit; one pinned by commit moves to the
 * head of the repo's default branch, still written as a commit, so it stays
 * pinned. Every consumer dependency on the same repo at the same ref moves
 * with it: they share one checkout and one commit.
 */
export function bump(root, alias, ref, { log = console.log } = {}) {
  const path = join(root, MANIFEST);
  // bump writes the manifest, so never through a link: it could land outside the repo.
  if (isLink(path)) throw new Error(`${MANIFEST} is a symlink; bump only rewrites a manifest that is a plain file`);
  const consumer = loadConsumer(root);
  if (!Object.hasOwn(consumer.dependencies, alias)) {
    throw new Error(`no dependency named "${alias}" (dependencies: ${Object.keys(consumer.dependencies).join(', ') || 'none'})`);
  }
  const current = parseRef(consumer.dependencies[alias]);
  if (current.local) throw new Error(`${alias} is a local package (${current.local}): it is read from this repo's working tree, so it has no pin to bump`);
  if (!current.repo) throw new Error(`${alias}: ${consumer.dependencies[alias]} is not a repo reference`);
  if (consumer.pins[current.repo]) {
    throw new Error(`${current.repo} is settled by pins: ${consumer.pins[current.repo]} in ${MANIFEST}, which wins over any dependency's ref; change or remove that pin instead`);
  }
  if (ref !== undefined && !REF.test(ref)) throw new Error(`bad ref ${JSON.stringify(ref)}: a branch, tag or commit name`);
  const resolvedPath = join(root, RESOLVED);
  if (!existsSync(resolvedPath)) throw new Error(`no ${RESOLVED}; run "skill-solidly sync" first`);
  const before = JSON.parse(readFileSync(resolvedPath, 'utf8'));

  let next = ref;
  let why = 'as given';
  if (next === undefined) {
    if (isSha(current.ref)) {
      const head = remoteHead(current.repo);
      next = head.sha;
      why = `head of ${head.branch}, the repo's default branch`;
    } else {
      next = current.ref;
      why = `newest commit of ${current.ref}`;
    }
  }
  // Fail before touching anything if the ref doesn't exist. ls-remote only
  // knows branch and tag names, so a commit is fetched to prove it exists.
  if (isSha(next)) {
    if (!remoteHasCommit(current.repo, next)) throw new Error(`${current.repo}: commit ${next} not found on ${repoUrl(current.repo)}`);
  } else resolveRemoteRef(current.repo, next);

  // Rewrite every consumer dependency on this repo at the old ref, in place.
  const text = readFileSync(path, 'utf8');
  // The checks above read the manifest earlier: refuse if it changed since.
  if (JSON.stringify(YAML.parse(text)?.dependencies ?? {}) !== JSON.stringify(consumer.dependencies)) {
    throw new Error(`${MANIFEST} changed while bump ran; run it again`);
  }
  const moved = Object.entries(consumer.dependencies)
    .filter(([, v]) => {
      const r = parseRef(v);
      return r.repo === current.repo && r.ref === current.ref;
    })
    .map(([a]) => a)
    .sort((a, b) => (b === alias) - (a === alias)); // the one asked for first
  const rewritten = rewriteRefs(text, moved, next);
  const prevWorkflows = snapshot(root, Object.keys(before.workflows ?? {}));

  if (rewritten !== text) writeFileSync(path, rewritten);
  let after;
  let graph;
  try {
    ({ graph, resolved: after } = syncGraph(root, { log: () => {} }));
  } catch (err) {
    // Restore only what bump wrote: never overwrite an edit made meanwhile.
    const restored = !isLink(path) && readFileSync(path, 'utf8') === rewritten;
    if (restored) writeFileSync(path, text);
    const state = restored ? `${MANIFEST} is restored` : `${MANIFEST} changed while sync ran, so bump left it as it is`;
    // A failed sync can leave a new package registered that the old manifest
    // doesn't need; --prune removes it, so check passes again.
    throw new Error(`${err.message}\n(${state}; checkouts may have moved, so run "skill-solidly sync --prune")`);
  }

  const report = { repo: current.repo, aliases: moved, ref: next, why, repos: [], workflows: [], headerOnly: [] };
  const repos = new Set([...Object.keys(before.checkouts ?? {}), ...Object.keys(after.checkouts)]);
  for (const repo of [...repos].sort()) {
    const from = before.checkouts?.[repo]?.sha ?? null;
    const to = after.checkouts[repo]?.sha ?? null;
    if (from === to) continue;
    const entry = { repo, from, to, added: [], dropped: [] };
    // The update is done: a commit list git can't produce is reported as unavailable, never an error.
    if (from && to) {
      const sub = join(root, after.checkouts[repo].path);
      Object.assign(entry, commitRange(sub, repo, from, to));
      if (!entry.unavailable) entry.changelogs = changelogsOf(graph, repo).map((c) => changelogDiff(sub, repo, from, to, c));
    }
    report.repos.push(entry);
  }
  const nowWorkflows = snapshot(root, Object.keys(after.workflows ?? {}));
  for (const file of [...new Set([...prevWorkflows.keys(), ...nowWorkflows.keys()])].sort()) {
    const a = prevWorkflows.get(file) ?? null;
    const b = nowWorkflows.get(file) ?? null;
    if (a === b) continue;
    const status = a === null ? 'new' : b === null ? 'removed' : 'changed';
    // A body that is the same is a header naming the new commit: not a change worth reading.
    if (status === 'changed' && workflowBody(a) === workflowBody(b)) report.headerOnly.push(file);
    else report.workflows.push({ path: file, status, ...lineStat(workflowBody(a ?? ''), workflowBody(b ?? '')) });
  }

  for (const line of formatReport(report)) log(line);
  return report;
}

/**
 * A declared changelog's diff, only ever of one file: a path that is a
 * directory at either commit, or missing at both, is reported as such
 * instead of diffed (a directory would print every file under it).
 */
function changelogDiff(sub, repo, from, to, c) {
  const types = [objectType(sub, from, c.path), objectType(sub, to, c.path)];
  if (types.includes('tree')) return { ...c, diff: '', problem: 'is a directory, not a file: not shown' };
  if (types.every((t) => t === null)) return { ...c, diff: '', problem: 'not found at either commit' };
  return { ...c, diff: fileDiff(sub, repo, from, to, c.path) };
}

/** The changelog each package of a repo declares: its package and its path inside the repo. */
function changelogsOf(graph, repo) {
  return [...graph.packages.values()]
    .filter((p) => p.repo === repo && p.manifest.changelog)
    .map((p) => ({ package: p.manifest.name, path: posix.normalize(posix.join(p.subdir || '.', p.manifest.changelog)) }))
    .sort((a, b) => a.package.localeCompare(b.package));
}

/**
 * Replace the ref of each alias's dependency scalar, leaving every other byte
 * of the file as it was: only the ref's characters inside the original token
 * change, so its quoting and escapes are kept. A YAML alias (`*pin`) is
 * edited at its anchor, once, and only when that anchor is itself one of the
 * dependencies being moved.
 */
export function rewriteRefs(text, aliases, ref) {
  const doc = YAML.parseDocument(text);
  const nodes = new Map(aliases.map((alias) => [alias, doc.getIn(['dependencies', alias], true)]));
  const edits = new Map();
  for (const [alias, own] of nodes) {
    const node = YAML.isAlias(own) ? own.resolve(doc) : own;
    if (!YAML.isScalar(node) || typeof node.value !== 'string' || !node.range) throw new Error(`dependencies.${alias}: expected a reference string`);
    if (YAML.isAlias(own) && ![...nodes.values()].includes(node)) {
      throw new Error(`dependencies.${alias}: its anchor is not one of the dependencies being bumped; write the reference out to bump it`);
    }
    if (edits.has(node)) continue;
    if (!['PLAIN', 'QUOTE_DOUBLE', 'QUOTE_SINGLE'].includes(node.type)) throw new Error(`dependencies.${alias}: write it on one line to bump it`);
    const [start, end] = node.range;
    const token = text.slice(start, end);
    const close = node.type === 'PLAIN' ? token.length : token.length - 1;
    const hash = token.indexOf('#');
    if (hash < 0 || hash >= close) throw new Error(`dependencies.${alias}: couldn't find its "#ref" to rewrite`);
    edits.set(node, { start: start + hash + 1, end: start + close, text: ref });
  }
  let out = text;
  for (const e of [...edits.values()].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  const was = doc.toJS().dependencies;
  const now = YAML.parse(out).dependencies;
  for (const alias of aliases) {
    const want = `${was[alias].slice(0, was[alias].indexOf('#') + 1)}${ref}`;
    if (now?.[alias] !== want) throw new Error(`dependencies.${alias}: couldn't rewrite it in place`);
  }
  return out;
}

const isLink = (full) => {
  try {
    return lstatSync(full).isSymbolicLink();
  } catch {
    return false;
  }
};

function snapshot(root, paths) {
  return new Map(paths.filter((p) => existsSync(join(root, p))).map((p) => [p, readFileSync(join(root, p), 'utf8')]));
}

/** Lines added and removed between two texts (a longest-common-subsequence count). */
export function lineStat(a, b) {
  // A final newline ends the last line; it doesn't start another.
  const split = (t) => (t === '' ? [] : (t.endsWith('\n') ? t.slice(0, -1) : t).split('\n'));
  const x = split(a);
  const y = split(b);
  let prev = new Array(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const row = new Array(y.length + 1).fill(0);
    for (let j = 1; j <= y.length; j++) row[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], row[j - 1]);
    prev = row;
  }
  const common = prev[y.length];
  return { added: y.length - common, removed: x.length - common };
}

export function formatReport(r) {
  const lines = [`bump ${r.aliases.join(', ')} (${r.repo}) to ${isSha(r.ref) ? short(r.ref) : r.ref}: ${r.why}`];
  if (r.repos.length === 0) lines.push('  no commit moved');
  for (const m of r.repos) {
    lines.push(`  ${m.repo}: ${short(m.from)} -> ${short(m.to)}`);
    if (!m.from || !m.to) continue;
    if (m.unavailable) {
      lines.push(`    commit list unavailable: ${m.unavailable}`);
      continue;
    }
    lines.push(`    ${short(m.from)}..${short(m.to)}: ${m.added.length} commit(s)`);
    for (const c of m.added) lines.push(`      ${c}`);
    for (const c of m.changelogs ?? []) {
      if (c.problem) {
        lines.push(`    ${c.package}'s changelog (${c.path}): ${c.problem}`);
        continue;
      }
      if (c.diff === null) {
        lines.push(`    ${c.package}'s changelog (${c.path}): diff unavailable (over ${DIFF_MAX / 1024 / 1024} MiB, or git couldn't fetch the file)`);
        continue;
      }
      if (!c.diff) {
        lines.push(`    ${c.package}'s changelog (${c.path}): unchanged`);
        continue;
      }
      lines.push(`    ${c.package}'s changelog (${c.path}):`);
      for (const l of c.diff.split('\n')) lines.push(`      ${l}`);
    }
    if (m.dropped.length) {
      const where = m.added.length ? 'is on another line of history' : 'is older';
      lines.push(`    ${short(m.to)} ${where}: it drops ${m.dropped.length} commit(s) of ${short(m.from)}`);
      for (const c of m.dropped) lines.push(`      - ${c}`);
    }
  }
  if (r.workflows.length) lines.push('  vendored workflows changed:');
  for (const w of r.workflows) lines.push(`    ${w.path}: +${w.added} -${w.removed}${w.status === 'changed' ? '' : ` (${w.status})`}`);
  if (r.headerOnly.length) lines.push(`  vendored workflows with only a new commit in their header: ${r.headerOnly.join(', ')}`);
  return lines;
}
