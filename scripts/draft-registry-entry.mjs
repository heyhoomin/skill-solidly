#!/usr/bin/env node
// Draft a registry entry from a local checkout of an upstream skill repo.
//
//   node scripts/draft-registry-entry.mjs <checkout dir> <owner/repo> [--include <glob-ish prefix>]... [--exclude <prefix>]...
//
// Prints YAML on stdout: one `versions` block pinned to the checkout's HEAD,
// exporting every SKILL.md folder found (minus excluded prefixes). Review the
// draft by hand before committing it: names, which skills are entry points,
// dependencies and the license all deserve a human look.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import YAML from 'yaml';

const [dir, repo, ...rest] = process.argv.slice(2);
if (!dir || !repo) {
  console.error('usage: draft-registry-entry.mjs <checkout dir> <owner/repo> [--include prefix]... [--exclude prefix]...');
  process.exit(1);
}
const include = [];
const exclude = ['node_modules', '.git', '.claude', '.agents', '.codex', '.cursor', 'evals', 'tests', 'test'];
for (let i = 0; i < rest.length; i += 2) (rest[i] === '--include' ? include : exclude).push(rest[i + 1]);

const sha = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const found = [];
const walk = (d) => {
  for (const name of readdirSync(d)) {
    const full = join(d, name);
    const rel = relative(dir, full);
    if (exclude.some((p) => rel === p || rel.startsWith(`${p}/`) || name === p)) continue;
    if (statSync(full).isDirectory()) walk(full);
    else if (name === 'SKILL.md') found.push(relative(dir, d) || '.');
  }
};
walk(dir);
const kept = found.filter((p) => include.length === 0 || include.some((i) => p === i || p.startsWith(`${i}/`))).sort();

const exports = {};
for (const path of kept) {
  const text = readFileSync(join(dir, path, 'SKILL.md'), 'utf8');
  const fm = /^---\n([\s\S]*?)\n---/.exec(text);
  let name = path === '.' ? repo.split('/')[1] : path.split('/').pop();
  try {
    const n = fm && YAML.parse(fm[1])?.name;
    if (typeof n === 'string' && /^[\w.-]+$/.test(n)) name = n;
  } catch {
    // keep the folder name
  }
  if (exports[name]) throw new Error(`two skills named "${name}": ${exports[name]} and ${path}; rename one in the draft`);
  exports[name] = path;
}
process.stdout.write(YAML.stringify({ versions: [{ from: sha, exports }] }, { lineWidth: 0 }));
console.error(`${kept.length} skill(s) at ${sha.slice(0, 12)}`);
