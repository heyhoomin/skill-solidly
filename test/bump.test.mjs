import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import { bump } from '../src/bump.mjs';
import { check, sync } from '../src/commands.mjs';
import { fakeGithub, sh, skill } from './helpers.mjs';

const quiet = { log: () => {} };
const read = (dir, path) => readFileSync(join(dir, path), 'utf8');
const resolvedOf = (dir) => JSON.parse(read(dir, 'skill-solidly/resolved.json'));

let gh;
let v1;

const toolManifest = (name, extra = []) =>
  [`name: ${name}`, 'exports:', '  t: skills/t', 'workflows:', '  ci: workflows/ci.yml', ...extra, ''].join('\n');
const ciTemplate = (step) =>
  ['name: ci', 'on: workflow_call', 'jobs:', '  x:', '    runs-on: ubuntu-latest', '    steps:', `      - run: echo {{skill-solidly path tool}} ${step}`, ''].join('\n');

/** A consumer whose manifest has comments and odd spacing that a bump must keep. */
const consumerManifest = (ref, more = []) =>
  [
    '# my consumer manifest',
    'targets: [claude]',
    'dependencies:      # what I use',
    `  tool: "pk/tool#${ref}"   # pinned on purpose`,
    ...more,
    'enable:',
    '  - tool:t',
    'workflows:',
    '  tool:ci: .github/workflows/tool-ci.yml',
    '',
  ].join('\n');

describe('bump', () => {
  beforeEach(() => {
    gh = fakeGithub();
    v1 = gh.commit('pk/tool', {
      'skills/t/SKILL.md': skill('t'),
      'workflows/ci.yml': ciTemplate('one'),
      'skill-solidly.yml': toolManifest('tool'),
    });
  });

  test('a dependency pinned by commit moves to the default branch head, still pinned, and reports what changed', () => {
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(v1) });
    sync(dir, quiet);
    gh.commit('pk/tool', { 'NOTES.md': 'unrelated' });
    const v3 = gh.commit('pk/tool', { 'workflows/ci.yml': ciTemplate('two') });
    const lines = [];
    const r = bump(dir, 'tool', undefined, { log: (l) => lines.push(l) });

    // Only the ref changed: comments, quoting and spacing are kept.
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest(v3));
    assert.equal(resolvedOf(dir).checkouts['pk/tool'].sha, v3);
    assert.match(r.why, /head of main, the repo's default branch/);
    assert.equal(r.repos.length, 1);
    assert.deepEqual([r.repos[0].from, r.repos[0].to], [v1, v3]);
    assert.equal(r.repos[0].added.length, 2);
    assert.deepEqual(r.workflows, [{ path: '.github/workflows/tool-ci.yml', status: 'changed', added: 1, removed: 1 }]);

    const out = lines.join('\n');
    assert.match(out, new RegExp(`pk/tool: ${v1.slice(0, 12)} -> ${v3.slice(0, 12)}`));
    assert.match(out, new RegExp(`${v1.slice(0, 12)}\\.\\.${v3.slice(0, 12)}: 2 commit\\(s\\)`));
    assert.match(out, /commit NOTES\.md/);
    assert.match(out, /\.github\/workflows\/tool-ci\.yml: \+1 -1/);
    assert.match(read(dir, '.github/workflows/tool-ci.yml'), /two/);
    assert.deepEqual(check(dir), []);
  });

  test('an explicit ref is written as given', () => {
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(v1) });
    sync(dir, quiet);
    const v2 = gh.commit('pk/tool', { 'NOTES.md': 'v2' }, { tag: 'v2.0.0' });
    gh.commit('pk/tool', { 'NOTES.md': 'v3' });
    bump(dir, 'tool', 'v2.0.0', quiet);
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest('v2.0.0'));
    assert.equal(resolvedOf(dir).checkouts['pk/tool'].sha, v2);
    assert.deepEqual(check(dir), []);

    // Back to an older commit: nothing added, and the commits it drops are named.
    const lines = [];
    const back = bump(dir, 'tool', v1, { log: (l) => lines.push(l) });
    assert.deepEqual([back.repos[0].added.length, back.repos[0].dropped.length], [0, 1]);
    assert.match(lines.join('\n'), new RegExp(`${v1.slice(0, 12)} is older: it drops 1 commit\\(s\\)`));
  });

  test('a dependency on a branch keeps naming it and moves to its newest commit', () => {
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest('main') });
    sync(dir, quiet);
    const v2 = gh.commit('pk/tool', { 'NOTES.md': 'v2' });
    const r = bump(dir, 'tool', undefined, quiet);
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest('main'));
    assert.equal(resolvedOf(dir).checkouts['pk/tool'].sha, v2);
    assert.match(r.why, /newest commit of main/);
    assert.deepEqual(r.workflows, []);
    assert.deepEqual(r.headerOnly, ['.github/workflows/tool-ci.yml']);
  });

  test('every dependency on the same repo at the same ref moves with it', () => {
    gh.commit('pk/tool', {
      'more/skills/m/SKILL.md': skill('m'),
      'more/skill-solidly.yml': 'name: more\nexports:\n  m: skills/m\n',
    });
    const v2 = gh.commit('pk/tool', { 'NOTES.md': 'v2' });
    const start = sh(join(gh.tmp, 'work', 'pk', 'tool'), 'rev-parse', 'HEAD~1');
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(start, [`  more: pk/tool/more#${start}`]) });
    sync(dir, quiet);
    const r = bump(dir, 'tool', undefined, quiet);
    assert.deepEqual(r.aliases, ['tool', 'more']);
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest(v2, [`  more: pk/tool/more#${v2}`]));
    assert.deepEqual(check(dir), []);
  });

  test('a failed sync restores the manifest', () => {
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(v1) });
    sync(dir, quiet);
    gh.commit('pk/tool', { 'skill-solidly.yml': 'name: tool\nexports:\n  other: skills/t\n' });
    assert.throws(() => bump(dir, 'tool', undefined, quiet), /tool has no skill "t"[\s\S]*restored/);
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest(v1));
  });

  test('refuses local packages, unknown aliases, pinned repos and odd refs', () => {
    gh.commit('pk/tool', { 'NOTES.md': 'v2' });
    const dir = gh.consumer({
      'skill-solidly.yml': consumerManifest(v1, ['  mine: ./mine']),
      'mine/skill-solidly.yml': 'name: mine\nexports:\n  s: .\n',
      'mine/SKILL.md': skill('s'),
    });
    sync(dir, quiet);
    assert.throws(() => bump(dir, 'mine', undefined, quiet), /mine is a local package \(\.\/mine\).*no pin to bump/);
    assert.throws(() => bump(dir, 'nope', undefined, quiet), /no dependency named "nope" \(dependencies: tool, mine\)/);
    assert.throws(() => bump(dir, 'tool', '--upload-pack=x', quiet), /bad ref/);
    assert.throws(() => bump(dir, 'tool', 'no-such-branch', quiet), /ref "no-such-branch" not found/);
    writeFileSync(join(dir, 'skill-solidly.yml'), `${consumerManifest(v1)}pins:\n  pk/tool: ${v1}\n`);
    assert.throws(() => bump(dir, 'tool', undefined, quiet), /pk\/tool is settled by pins/);
  });

  test("shows the diff of each bumped package's declared changelog", () => {
    gh.commit('pk/tool', {
      'CHANGELOG.md': '# Changelog\n\n## 1.0\n- first\n',
      'skill-solidly.yml': toolManifest('tool', ['changelog: CHANGELOG.md']),
      'more/skills/m/SKILL.md': skill('m'),
      'more/NEWS.md': 'news 1\n',
      'more/skill-solidly.yml': 'name: more\nexports:\n  m: skills/m\nchangelog: ./NEWS.md\n',
    });
    const start = sh(join(gh.tmp, 'work', 'pk', 'tool'), 'rev-parse', 'HEAD');
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(start, [`  more: pk/tool/more#${start}`]) });
    sync(dir, quiet);
    gh.commit('pk/tool', { 'CHANGELOG.md': '# Changelog\n\n## 1.1\n- second\n\n## 1.0\n- first\n' });
    const lines = [];
    const r = bump(dir, 'tool', undefined, { log: (l) => lines.push(l) });
    const [more, tool] = r.repos[0].changelogs;
    assert.deepEqual([more.package, more.path, more.diff], ['more', 'more/NEWS.md', '']);
    assert.equal(tool.path, 'CHANGELOG.md');
    assert.match(tool.diff, /^\+## 1\.1\n\+- second$/m);
    assert.doesNotMatch(tool.diff, /^\+## 1\.0/m);
    const out = lines.join('\n');
    assert.match(out, /tool's changelog \(CHANGELOG\.md\):\n(.*\n)*\s+\+- second/);
    assert.match(out, /more's changelog \(more\/NEWS\.md\): unchanged/);
  });

  test('a changelog path must stay inside its package', () => {
    for (const bad of ['../CHANGELOG.md', '/etc/passwd', 'a/../../x.md', 'docs/', '.git/config']) {
      gh.commit('pk/tool', { 'skill-solidly.yml': toolManifest('tool', [`changelog: ${JSON.stringify(bad)}`]) });
      const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest('main') });
      assert.throws(() => sync(dir, quiet), /changelog: .* is not a file inside the package/, bad);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
