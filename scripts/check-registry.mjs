#!/usr/bin/env node
// Check every registry entry against its upstream: build a throwaway consumer
// that depends on each registry repo at each of its `versions[].from`
// commits, run sync, and run check (which verifies that every exported skill
// folder has a SKILL.md at that commit). Needs network access to GitHub.
//
//   node scripts/check-registry.mjs
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { check, sync } from '../src/commands.mjs';
import { readYaml, registryDir } from '../src/manifest.mjs';

const entries = [];
for (const owner of readdirSync(registryDir())) {
  for (const file of readdirSync(join(registryDir(), owner))) {
    if (!file.endsWith('.yml')) continue;
    const repo = `${owner}/${file.replace(/\.yml$/, '')}`;
    const entry = readYaml(join(registryDir(), owner, file));
    for (const v of entry.versions ?? [{ from: null }]) entries.push({ repo, sha: v.from });
  }
}

let failed = 0;
for (const { repo, sha } of entries) {
  if (!sha) {
    console.log(`- ${repo}: no versions; skipped`);
    continue;
  }
  const dir = mkdtempSync(join(tmpdir(), 'skill-solidly-registry-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  writeFileSync(join(dir, 'skill-solidly.yml'), `dependencies:\n  it: ${repo}#${sha}\n`);
  try {
    sync(dir, { log: () => {} });
    const problems = check(dir);
    if (problems.length) throw new Error(problems.join('\n'));
    console.log(`✓ ${repo} @ ${sha.slice(0, 12)}`);
  } catch (err) {
    failed++;
    console.log(`✗ ${repo} @ ${sha.slice(0, 12)}\n${err.message.replace(/^/gm, '    ')}`);
  }
}
process.exit(failed ? 1 : 0);
