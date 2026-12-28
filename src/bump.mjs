// `skill-solidly bump <alias> [ref]`: move one dependency's pin in the
// consumer's skill-solidly.yml, sync, and show what moved. Like sync it only
// fetches, checks out and writes files; the report reads git history and the
// rendered workflows, never runs package code.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import YAML from 'yaml';
import { join, posix } from 'node:path';
import { commitRange, fileDiff, isSha, remoteHead, resolveRemoteRef } from './git.mjs';
import { loadConsumer, MANIFEST, parseRef, RESOLVED } from './manifest.mjs';
import { syncGraph } from './commands.mjs';
import { workflowBody } from './workflows.mjs';

const short = (sha) => (sha ? sha.slice(0, 12) : '(none)');
// A ref given on the command line: a branch, tag or commit name. Never
// starting with "-", so it can't be read as a git option.
const REF = /^[\w][\w./-]*$/;

/**
 * Bump `alias` to `ref`. Without `ref`: a dependency on a branch or tag keeps
 * naming it and moves to its newest commit; one pinned by commit moves to the
 * head of the repo's default branch, still written as a commit, so it stays
 * pinned. Every consumer dependency on the same repo at the same ref moves
 * with it: they share one checkout and one commit.
 */
export function bump(root, alias, ref, { log = console.log } = {}) {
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
  resolveRemoteRef(current.repo, next); // fail before touching anything if the ref doesn't exist

  // Rewrite every consumer dependency on this repo at the old ref, in place.
  const path = join(root, MANIFEST);
  const text = readFileSync(path, 'utf8');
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
    writeFileSync(path, text);
    throw new Error(`${err.message}\n(${MANIFEST} is restored; checkouts may have moved, so run "skill-solidly sync")`);
  }

  const report = { repo: current.repo, aliases: moved, ref: next, why, repos: [], workflows: [], headerOnly: [] };
  const repos = new Set([...Object.keys(before.checkouts ?? {}), ...Object.keys(after.checkouts)]);
  for (const repo of [...repos].sort()) {
    const from = before.checkouts?.[repo]?.sha ?? null;
    const to = after.checkouts[repo]?.sha ?? null;
    if (from === to) continue;
    const entry = { repo, from, to, added: [], dropped: [] };
    if (from && to) {
      const sub = join(root, after.checkouts[repo].path);
      Object.assign(entry, commitRange(sub, repo, from, to));
      entry.changelogs = changelogsOf(graph, repo).map((c) => ({ ...c, diff: fileDiff(sub, repo, from, to, c.path) }));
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

/** The changelog each package of a repo declares: its package and its path inside the repo. */
function changelogsOf(graph, repo) {
  return [...graph.packages.values()]
    .filter((p) => p.repo === repo && p.manifest.changelog)
    .map((p) => ({ package: p.manifest.name, path: posix.normalize(posix.join(p.subdir || '.', p.manifest.changelog)) }))
    .sort((a, b) => a.package.localeCompare(b.package));
}

/** Replace the ref of each alias's dependency scalar, leaving every other byte of the file as it was. */
export function rewriteRefs(text, aliases, ref) {
  const doc = YAML.parseDocument(text);
  const edits = aliases.map((alias) => {
    const node = doc.getIn(['dependencies', alias], true);
    if (!YAML.isScalar(node) || typeof node.value !== 'string' || !node.range) throw new Error(`dependencies.${alias}: expected a reference string`);
    const value = `${node.value.slice(0, node.value.indexOf('#') + 1)}${ref}`;
    const q = node.type === 'QUOTE_DOUBLE' ? '"' : node.type === 'QUOTE_SINGLE' ? "'" : '';
    if (!q && node.type !== 'PLAIN') throw new Error(`dependencies.${alias}: write it on one line to bump it`);
    return { start: node.range[0], end: node.range[1], text: `${q}${value}${q}`, alias, value };
  });
  let out = text;
  for (const e of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  const check = YAML.parseDocument(out);
  for (const e of edits) {
    if (check.getIn(['dependencies', e.alias]) !== e.value) throw new Error(`dependencies.${e.alias}: couldn't rewrite it in place`);
  }
  return out;
}

function snapshot(root, paths) {
  return new Map(paths.filter((p) => existsSync(join(root, p))).map((p) => [p, readFileSync(join(root, p), 'utf8')]));
}

/** Lines added and removed between two texts (a longest-common-subsequence count). */
export function lineStat(a, b) {
  const split = (t) => (t === '' ? [] : t.split('\n'));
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
    lines.push(`    ${short(m.from)}..${short(m.to)}: ${m.added.length} commit(s)`);
    for (const c of m.added) lines.push(`      ${c}`);
    for (const c of m.changelogs ?? []) {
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
