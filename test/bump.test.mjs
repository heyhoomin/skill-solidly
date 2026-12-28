import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import { bump, formatReport, lineStat } from '../src/bump.mjs';
import { commitRange, fileDiff } from '../src/git.mjs';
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
    for (const bad of ['../CHANGELOG.md', '/etc/passwd', 'a/../../x.md', 'docs/', '.git/config', '.', './.', 'docs/.']) {
      gh.commit('pk/tool', { 'skill-solidly.yml': toolManifest('tool', [`changelog: ${JSON.stringify(bad)}`]) });
      const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest('main') });
      assert.throws(() => sync(dir, quiet), /changelog: .* is not a file inside the package/, bad);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an explicit commit that is not on the remote is refused before anything is written', () => {
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(v1) });
    sync(dir, quiet);
    const before = read(dir, 'skill-solidly/resolved.json');
    const err = (() => {
      try {
        bump(dir, 'tool', 'f'.repeat(40), quiet);
      } catch (e) {
        return e.message;
      }
    })();
    assert.match(err, /pk\/tool: commit f{40} not found/);
    assert.doesNotMatch(err, /restored/); // refused up front, not after a failed sync
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest(v1));
    assert.equal(read(dir, 'skill-solidly/resolved.json'), before);
  });

  test('refuses to write through a symlinked manifest', () => {
    const outside = mkdtempSync(join(tmpdir(), 'skill-solidly-outside-'));
    writeFileSync(join(outside, 'shared.yml'), consumerManifest(v1));
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(v1) });
    sync(dir, quiet);
    rmSync(join(dir, 'skill-solidly.yml'));
    symlinkSync(join(outside, 'shared.yml'), join(dir, 'skill-solidly.yml'));
    gh.commit('pk/tool', { 'NOTES.md': 'v2' });
    assert.throws(() => bump(dir, 'tool', undefined, quiet), /skill-solidly\.yml is a symlink/);
    assert.equal(read(outside, 'shared.yml'), consumerManifest(v1));
  });

  test('keeps the original spelling of a quoted value: escapes and quotes stay as written', () => {
    const v2 = gh.commit('pk/tool', { 'NOTES.md': 'v2' });
    const escaped = (ref) => consumerManifest(ref).replace(`"pk/tool#${ref}"`, `"pk\\/tool#${ref}"`);
    const dir = gh.consumer({ 'skill-solidly.yml': escaped(v1) });
    sync(dir, quiet);
    bump(dir, 'tool', v2, quiet);
    assert.equal(read(dir, 'skill-solidly.yml'), escaped(v2));
  });

  test('a YAML alias of a bumped dependency is edited once, at its anchor', () => {
    gh.commit('pk/tool', { 'NOTES.md': 'v2' });
    const v3 = gh.commit('pk/tool', { 'NOTES.md': 'v3' });
    const anchored = (ref) => consumerManifest(ref, ['  again: *pin']).replace(`tool: "pk/tool#${ref}"`, `tool: &pin "pk/tool#${ref}"`);
    const dir = gh.consumer({ 'skill-solidly.yml': anchored(v1) });
    sync(dir, quiet);
    const r = bump(dir, 'tool', undefined, quiet);
    assert.deepEqual(r.aliases, ['tool', 'again']);
    assert.equal(read(dir, 'skill-solidly.yml'), anchored(v3));

    // An anchor outside the dependencies being moved isn't bump's to edit.
    const outside = `x-ref: &pin "pk/tool#${v3}"\n${consumerManifest(v3).replace(`tool: "pk/tool#${v3}"`, 'tool: *pin')}`;
    writeFileSync(join(dir, 'skill-solidly.yml'), outside);
    assert.throws(() => bump(dir, 'tool', v1, quiet), /dependencies\.tool: its anchor is not one of the dependencies being bumped/);
    assert.equal(read(dir, 'skill-solidly.yml'), outside);
  });

  test('a failed sync that registered a new package says to prune it, and pruning leaves check clean', () => {
    gh.commit('pk/other', { 'skills/o/SKILL.md': skill('o'), 'skill-solidly.yml': 'name: other\nexports:\n  o: skills/o\n' });
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(v1) });
    sync(dir, quiet);
    gh.commit('pk/tool', { 'skill-solidly.yml': 'name: tool\nexports:\n  other: skills/t\ndependencies:\n  o: pk/other#main\n' });
    assert.throws(() => bump(dir, 'tool', undefined, quiet), /restored; checkouts may have moved, so run "skill-solidly sync --prune"/);
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest(v1));
    sync(dir, quiet); // a plain sync leaves the failed sync's registration behind
    assert.match(check(dir).join('\n'), /pk-other/);
    sync(dir, { ...quiet, prune: true });
    assert.deepEqual(check(dir), []);
  });

  test('a commit range whose history cannot be fetched is reported as unavailable, not as a short list', () => {
    const a = v1;
    gh.commit('pk/tool', { 'NOTES.md': 'b' });
    const c = gh.commit('pk/tool', { 'NOTES.md': 'c' });
    // A shallow checkout holding only the two endpoints, like sync leaves one.
    const sub = join(gh.tmp, 'shallow');
    sh(gh.tmp, 'clone', '-q', '--depth', '1', `${gh.base}/pk/tool.git`, sub);
    sh(sub, 'fetch', '-q', '--depth', '1', 'origin', a);
    renameSync(join(gh.base, 'pk', 'tool.git'), join(gh.base, 'pk', 'gone.git')); // the remote goes away
    const range = commitRange(sub, 'pk/tool', a, c);
    assert.match(range.unavailable, /couldn't fetch the full history of pk\/tool/);
    assert.deepEqual([range.added, range.dropped], [[], []]);

    // A commit the checkout doesn't have is unavailable too, not an error after the update.
    const full = join(gh.tmp, 'full');
    sh(gh.tmp, 'clone', '-q', join(gh.tmp, 'work', 'pk', 'tool'), full);
    const missing = commitRange(full, 'pk/tool', 'e'.repeat(40), c);
    assert.match(missing.unavailable, /eeeeeeeeeeee not found in pk\/tool/);

    const out = formatReport({ repo: 'pk/tool', aliases: ['tool'], ref: c, why: 'as given', repos: [{ repo: 'pk/tool', from: a, to: c, ...range }], workflows: [], headerOnly: [] });
    assert.ok(out.includes('    commit list unavailable: couldn\'t fetch the full history of pk/tool'));
    assert.ok(!out.some((l) => /commit\(s\)|drops/.test(l)));
  });

  test('a changelog diff git cannot read is reported as unavailable, not an error after the update', () => {
    const c1 = gh.commit('pk/tool', { 'CHANGELOG.md': 'one\n' });
    const c2 = gh.commit('pk/tool', { 'CHANGELOG.md': 'two\n' });
    // A blob-less clone, like the history commitRange fetches; then the remote goes away.
    const sub = join(gh.tmp, 'blobless');
    sh(gh.tmp, '-C', join(gh.base, 'pk', 'tool.git'), 'config', 'uploadpack.allowFilter', 'true');
    sh(gh.tmp, 'clone', '-q', '--filter=blob:none', '--no-checkout', `file://${gh.base}/pk/tool.git`, sub);
    renameSync(join(gh.base, 'pk', 'tool.git'), join(gh.base, 'pk', 'gone.git'));
    assert.equal(fileDiff(sub, 'pk/tool', c1, c2, 'CHANGELOG.md'), null);

    const repos = [{ repo: 'pk/tool', from: c1, to: c2, added: ['x'], dropped: [], changelogs: [{ package: 'tool', path: 'CHANGELOG.md', diff: null }] }];
    const out = formatReport({ repo: 'pk/tool', aliases: ['tool'], ref: c2, why: 'as given', repos, workflows: [], headerOnly: [] });
    assert.ok(out.includes("    tool's changelog (CHANGELOG.md): diff unavailable (over 16 MiB, or git couldn't fetch the file)"));
  });

  test('a changelog that is a directory, or missing, is named as such and not diffed', () => {
    gh.commit('pk/tool', {
      'docs/a.md': 'first-line-marker\n',
      'skill-solidly.yml': toolManifest('tool', ['changelog: docs']),
      'more/skills/m/SKILL.md': skill('m'),
      'more/skill-solidly.yml': 'name: more\nexports:\n  m: skills/m\nchangelog: NEWS.md\n',
    });
    const start = sh(join(gh.tmp, 'work', 'pk', 'tool'), 'rev-parse', 'HEAD');
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(start, [`  more: pk/tool/more#${start}`]) });
    sync(dir, quiet);
    gh.commit('pk/tool', { 'docs/a.md': 'second-line-marker\n', 'docs/b.md': 'secret-ish\n' });
    const lines = [];
    const r = bump(dir, 'tool', undefined, { log: (l) => lines.push(l) });
    const [more, tool] = r.repos[0].changelogs;
    assert.equal(tool.problem, 'is a directory, not a file: not shown');
    assert.equal(more.problem, 'not found at either commit');
    const out = lines.join('\n');
    assert.match(out, /tool's changelog \(docs\): is a directory, not a file: not shown/);
    assert.match(out, /more's changelog \(more\/NEWS\.md\): not found at either commit/);
    // Markers no commit hash can contain (a hash is hex; an earlier `a2` matched one about one run in ten).
    assert.doesNotMatch(out, /secret-ish|first-line-marker|second-line-marker/);
  });

  test('a changelog diff past the default 1 MiB buffer is shown; one past the limit is unavailable', () => {
    gh.commit('pk/tool', { 'CHANGELOG.md': 'start\n', 'skill-solidly.yml': toolManifest('tool', ['changelog: CHANGELOG.md']) });
    const start = sh(join(gh.tmp, 'work', 'pk', 'tool'), 'rev-parse', 'HEAD');
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(start) });
    sync(dir, quiet);
    const big = `${'x'.repeat(99)}\n`.repeat(13000); // about 1.3 MB of diff
    const to = gh.commit('pk/tool', { 'CHANGELOG.md': big });
    const lines = [];
    const r = bump(dir, 'tool', undefined, { log: (l) => lines.push(l) });
    assert.equal(resolvedOf(dir).checkouts['pk/tool'].sha, to);
    assert.ok(r.repos[0].changelogs[0].diff.length > 1024 * 1024);
    assert.match(lines.join('\n'), /tool's changelog \(CHANGELOG\.md\):\n/);
    // Past the limit it is unavailable, not an error after the update.
    const sub = join(dir, resolvedOf(dir).checkouts['pk/tool'].path);
    assert.equal(fileDiff(sub, 'pk/tool', start, to, 'CHANGELOG.md', { maxBuffer: 1024 }), null);
  });

  test('a tag with + or @ in its name can be bumped to', () => {
    const dir = gh.consumer({ 'skill-solidly.yml': consumerManifest(v1) });
    sync(dir, quiet);
    const v2 = gh.commit('pk/tool', { 'NOTES.md': 'v2' }, { tag: 'v2.0.0+build.1' });
    bump(dir, 'tool', 'v2.0.0+build.1', quiet);
    assert.equal(read(dir, 'skill-solidly.yml'), consumerManifest('v2.0.0+build.1'));
    assert.equal(resolvedOf(dir).checkouts['pk/tool'].sha, v2);
    const v3 = gh.commit('pk/tool', { 'NOTES.md': 'v3' }, { tag: 'release@next' });
    bump(dir, 'tool', 'release@next', quiet);
    assert.equal(resolvedOf(dir).checkouts['pk/tool'].sha, v3);
    for (const bad of ['-x', '.hidden', 'a b', 'a#b', 'a:b', '@{-1}']) assert.throws(() => bump(dir, 'tool', bad, quiet), /bad ref/, bad);
  });

  test('line counts: a final newline ends the last line, it does not add one', () => {
    assert.deepEqual(lineStat('', 'one\n'), { added: 1, removed: 0 });
    assert.deepEqual(lineStat('a\nb\nc\n', ''), { added: 0, removed: 3 });
    assert.deepEqual(lineStat('a\n\nb\n', 'a\n\nb\nc\n'), { added: 1, removed: 0 }); // a real blank line stays a line
    assert.deepEqual(lineStat('a', 'a\n'), { added: 0, removed: 0 });
  });
});
