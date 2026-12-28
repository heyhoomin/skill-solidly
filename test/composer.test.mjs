import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, test } from 'node:test';
import { bindings, check, packagePath, sync, syncFrozen } from '../src/commands.mjs';
import { fakeGithub, sh, skill } from './helpers.mjs';
import { BEGIN, END } from '../src/wrappers.mjs';

const quiet = { log: () => {} };
const read = (dir, path) => readFileSync(join(dir, path), 'utf8');
const resolvedOf = (dir) => JSON.parse(read(dir, 'skill-solidly/resolved.json'));
const submodules = (dir) =>
  sh(dir, 'ls-files', '-s', '--', 'skill-solidly/packages')
    .split('\n')
    .filter((l) => l.startsWith('160000'))
    .map((l) => l.split('\t')[1])
    .sort();

let gh;
let finderSha;

/** loop --(reviewer default)--> reviewer --(finder default)--> finder (no manifest: registry) */
function setupChain() {
  gh = fakeGithub();
  const registry = join(gh.tmp, 'registry');
  mkdirSync(join(registry, 'up'), { recursive: true });
  writeFileSync(join(registry, 'up', 'finder.yml'), 'name: finder-pkg\nexports:\n  find: skills/find\n');
  process.env.SKILL_SOLIDLY_REGISTRY = registry;

  finderSha = gh.commit('up/finder', { 'skills/find/SKILL.md': skill('find') });
  gh.commit('pk/reviewer', {
    'skills/reviewer/SKILL.md': skill('reviewer', 'Run the skill bound to `finder`.'),
    'skill-solidly.yml': [
      'name: reviewer',
      'exports:',
      '  reviewer: skills/reviewer',
      'params:',
      `  finder: { type: skill, default: "up/finder/skills/find#${finderSha}" }`,
      '',
    ].join('\n'),
  });
  gh.commit('pk/loop', {
    'skills/round/SKILL.md': skill('round', 'Use the skill bound to `reviewer`.'),
    'skill-solidly.yml': [
      'name: loop',
      'exports:',
      '  round: skills/round',
      'params:',
      '  base_branch: { type: string, default: main }',
      '  round_cap: { type: int, default: 5 }',
      '  reviewer: { type: skill, default: "pk/reviewer#main" }',
      'peers:',
      '  - { kind: agents-md-section, section: Review Rules }',
      '',
    ].join('\n'),
  });
}

function consumerWith(manifestLines, extra = {}) {
  return gh.consumer({
    'skill-solidly.yml': [...manifestLines, ''].join('\n'),
    'AGENTS.md': '# Repo\n\n## Review Rules\n\nBe strict.\n',
    ...extra,
  });
}

const baseManifest = ['targets: [claude, codex]', 'dependencies:', '  loop: pk/loop#main', 'enable:', '  - loop:round'];

describe('sync', () => {
  beforeEach(setupChain);

  test('checks out the whole chain as flat siblings and binds defaults of defaults', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    assert.deepEqual(submodules(dir), [
      'skill-solidly/packages/pk-loop', // checkouts are named <owner>-<repo>
      'skill-solidly/packages/pk-reviewer',
      'skill-solidly/packages/up-finder',
    ]);
    const r = resolvedOf(dir);
    assert.equal(r.packages['finder-pkg'].manifest, 'registry');
    assert.equal(r.packages['finder-pkg'].sha, finderSha);
    assert.deepEqual(r.bindings.loop, {
      base_branch: 'main',
      round_cap: 5,
      reviewer: { skill: 'skill-solidly/packages/pk-reviewer/skills/reviewer' },
    });
    assert.deepEqual(r.bindings.reviewer, { finder: { skill: 'skill-solidly/packages/up-finder/skills/find' } });
    assert.match(r.packages['finder-pkg'].requestedBy[0], /reviewer\.finder \(default\)/);

    for (const target of ['.claude/skills', '.agents/skills']) {
      const w = read(dir, `${target}/round/SKILL.md`);
      assert.match(w, /^---\nname: round\ndescription: round skill\n---/);
      assert.match(w, /Read skill-solidly\/packages\/pk-loop\/skills\/round\/SKILL\.md/);
      assert.match(w, /- reviewer: skill-solidly\/packages\/pk-reviewer\/skills\/reviewer/);
      assert.match(w, /Package: loop, installed at skill-solidly\/packages\/pk-loop/);
      // Only the package's own bindings: the reviewer reads its finder binding when it runs.
      assert.doesNotMatch(w, /finder/);
      assert.match(w, /A bound skill reads its own bindings from skill-solidly\/resolved\.json/);
    }
    assert.deepEqual(check(dir), []);
  });

  test('a default the consumer replaced is never fetched', () => {
    const dir = consumerWith(
      [...baseManifest, 'args:', '  loop:', '    reviewer: ./skills/mine', '    round_cap: 3'],
      { 'skills/mine/SKILL.md': skill('mine') },
    );
    sync(dir, quiet);
    assert.deepEqual(submodules(dir), ['skill-solidly/packages/pk-loop']);
    const r = resolvedOf(dir);
    assert.deepEqual(r.bindings.loop.reviewer, { skill: 'skills/mine' });
    assert.equal(r.bindings.loop.round_cap, 3);
    assert.deepEqual(check(dir), []);
  });

  test('works when .gitmodules is staged for deletion', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'sync');
    sh(dir, 'submodule', 'deinit', '-q', '--all', '-f');
    sh(dir, 'rm', '-q', '-r', '--cached', 'skill-solidly/packages');
    sh(dir, 'rm', '-q', '--cached', '.gitmodules');
    rmSync(join(dir, '.gitmodules'));
    rmSync(join(dir, 'skill-solidly'), { recursive: true, force: true });
    rmSync(join(dir, '.git', 'modules'), { recursive: true, force: true });
    sync(dir, quiet);
    assert.deepEqual(check(dir), []);
  });

  test('rejects arguments of the wrong type', () => {
    const dir = consumerWith([...baseManifest, 'args:', '  loop:', '    round_cap: lots']);
    assert.throws(() => sync(dir, quiet), /loop\.round_cap: expected an integer/);
  });

  test('keeps the consumer block of a wrapper across syncs', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    const path = join(dir, '.claude/skills/round/SKILL.md');
    writeFileSync(path, `${readFileSync(path, 'utf8')}\nLocal note: be extra careful.\n`);
    sync(dir, quiet);
    assert.match(readFileSync(path, 'utf8'), /Local note: be extra careful\./);
    assert.deepEqual(check(dir), []);
  });

  test('writes one wrapper: .claude/skills links to the .agents/skills copy', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    const link = join(dir, '.claude/skills/round');
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    assert.equal(readlinkSync(link), '../../.agents/skills/round');
    assert.equal(lstatSync(join(dir, '.agents/skills/round')).isDirectory(), true);
    assert.deepEqual(resolvedOf(dir).wrappers, ['.agents/skills/round/SKILL.md', '.claude/skills/round']);
    assert.deepEqual(check(dir), []);

    rmSync(link);
    assert.match(check(dir).join('\n'), /\.claude\/skills\/round: should be a symlink/);
  });

  test('replaces an old copied wrapper with the link, but never a hand-made skill', () => {
    const dir = consumerWith(baseManifest);
    mkdirSync(join(dir, '.claude/skills/round'), { recursive: true });
    writeFileSync(join(dir, '.claude/skills/round/SKILL.md'), '---\nname: round\n---\nmine\n');
    assert.throws(() => sync(dir, quiet), /\.claude\/skills\/round is a skill skill-solidly did not write/);

    writeFileSync(join(dir, '.claude/skills/round/SKILL.md'), `---\nname: round\n---\n${BEGIN}\nold\n${END}\n`);
    sync(dir, quiet);
    assert.equal(lstatSync(join(dir, '.claude/skills/round')).isSymbolicLink(), true);
    assert.deepEqual(check(dir), []);
  });

  test('claude: import gives Claude its own wrapper that imports the shared one', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    const notes = '\nClaude only: prefer the gh CLI.\n';
    const withImport = (extra) =>
      writeFileSync(join(dir, 'skill-solidly.yml'), [...baseManifest.slice(0, -1), `  - { skill: loop:round${extra} }`, ''].join('\n'));

    withImport(', claude: import');
    sync(dir, quiet);
    const shared = read(dir, '.agents/skills/round/SKILL.md');
    const path = join(dir, '.claude/skills/round/SKILL.md');
    assert.equal(lstatSync(join(dir, '.claude/skills/round')).isDirectory(), true);
    assert.equal(read(dir, '.agents/skills/round/SKILL.md'), shared, 'the shared wrapper is untouched');
    const w = readFileSync(path, 'utf8');
    assert.match(w, /^---\nname: round\ndescription: round skill\n---/);
    assert.match(w, /^@\.\.\/\.\.\/\.\.\/\.agents\/skills\/round\/SKILL\.md$/m);
    assert.doesNotMatch(w, /Bindings/);
    writeFileSync(path, w + notes);
    sync(dir, quiet);
    assert.match(readFileSync(path, 'utf8'), /Claude only: prefer the gh CLI\./);
    assert.deepEqual(check(dir), []);

    // Back to a link would drop the notes: refused until they move.
    withImport('');
    assert.throws(() => sync(dir, quiet), /has Claude-only notes or files; add "claude: import"/);
    writeFileSync(path, w);
    sync(dir, quiet);
    assert.equal(lstatSync(join(dir, '.claude/skills/round')).isSymbolicLink(), true);
    assert.deepEqual(check(dir), []);
  });

  test('with only the claude target, wrappers are real files', () => {
    const dir = consumerWith(['targets: [claude]', ...baseManifest.filter((l) => !l.startsWith('targets:'))]);
    sync(dir, quiet);
    assert.equal(lstatSync(join(dir, '.claude/skills/round')).isDirectory(), true);
    assert.equal(existsSync(join(dir, '.agents/skills/round')), false);
    assert.deepEqual(check(dir), []);
  });

  test('removes wrappers for exports no longer enabled', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    writeFileSync(join(dir, 'skill-solidly.yml'), ['targets: [claude]', 'dependencies:', '  loop: pk/loop#main', 'enable: []', ''].join('\n'));
    sync(dir, quiet);
    assert.equal(existsSync(join(dir, '.claude/skills/round')), false);
    assert.equal(existsSync(join(dir, '.agents/skills/round')), false);
  });
});

describe('reading bindings', () => {
  beforeEach(setupChain);

  test('bindings and path read resolved.json for scripts', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    assert.equal(packagePath(dir, 'loop'), 'skill-solidly/packages/pk-loop');
    assert.equal(bindings(dir, 'loop', 'round_cap'), 5);
    assert.deepEqual(bindings(dir, 'reviewer'), { finder: { skill: 'skill-solidly/packages/up-finder/skills/find' } });
    assert.throws(() => bindings(dir, 'nope'), /no package named "nope"/);
    assert.throws(() => bindings(dir, 'loop', 'nope'), /loop has no param "nope"/);
  });
});

describe('optional params and context', () => {
  beforeEach(setupChain);

  test('a param with default null binds null, and an argument replaces it', () => {
    gh.commit('pk/loop', {
      'skill-solidly.yml': [
        'name: loop',
        'exports:',
        '  round: skills/round',
        'params:',
        '  issue_linker: { type: skill, default: null }',
        '',
      ].join('\n'),
    });
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    assert.deepEqual(resolvedOf(dir).bindings.loop, { issue_linker: null });
    assert.match(read(dir, '.claude/skills/round/SKILL.md'), /- issue_linker: \(none: the skill uses its own default behaviour\)/);
    assert.deepEqual(check(dir), []);
  });

  test('context files are listed in the wrapper with their condition, from the repo or a package', () => {
    gh.commit('pk/notes', { 'lessons/rounds.md': '# Round lessons\n' });
    const dir = consumerWith(
      [
        ...baseManifest,
        'context:',
        '  loop:round:',
        '    - { file: ./docs/incidents.md, when: a reviewer fails twice in a row }',
        '    - { file: "pk/notes/lessons/rounds.md#main", when: a round will not converge }',
      ],
      { 'docs/incidents.md': '# Incidents\n' },
    );
    sync(dir, quiet);
    const r = resolvedOf(dir);
    assert.deepEqual(r.context['skill-solidly/packages/pk-loop/skills/round'], [
      { file: 'docs/incidents.md', when: 'a reviewer fails twice in a row' },
      { file: 'skill-solidly/packages/pk-notes/lessons/rounds.md', when: 'a round will not converge' },
    ]);
    assert.match(r.checkouts['pk/notes'].requestedBy[0], /context for loop:round/);
    assert.equal(r.packages.notes, undefined); // a repo used only for files is a checkout, not a package
    const w = read(dir, '.agents/skills/round/SKILL.md');
    assert.match(w, /read each file only when its condition applies/);
    assert.match(w, /- docs\/incidents\.md: when a reviewer fails twice in a row/);
    assert.deepEqual(check(dir), []);
  });

  test('check fails when a context file is missing', () => {
    const dir = consumerWith([...baseManifest, 'context:', '  loop:round:', '    - { file: ./docs/gone.md, when: always }']);
    sync(dir, quiet);
    assert.match(check(dir).join('\n'), /docs\/gone\.md does not exist/);
  });

  test('context for an unknown export is an error', () => {
    const dir = consumerWith([...baseManifest, 'context:', '  loop:nope:', '    - { file: ./x.md, when: always }']);
    assert.throws(() => sync(dir, quiet), /context loop:nope: no skill "nope"/);
  });
});

describe('shared settings', () => {
  beforeEach(setupChain);

  /** Two packages that both declare `issue_tracker`, plus the chain's loop. */
  function withTwoTrackers(manifestLines) {
    gh.commit('pk/filer', {
      'skills/file/SKILL.md': skill('file'),
      'skill-solidly.yml': [
        'name: filer',
        'exports:',
        '  file: skills/file',
        'params:',
        '  issue_tracker: { type: "enum[none, github, linear]", default: none }',
        '',
      ].join('\n'),
    });
    gh.commit('pk/loop', {
      'skill-solidly.yml': [
        'name: loop',
        'exports:',
        '  round: skills/round',
        'params:',
        '  issue_tracker: { type: "enum[none, github, linear]", default: none }',
        '  round_cap: { type: int, default: 5 }',
        '',
      ].join('\n'),
    });
    return consumerWith(['dependencies:', '  loop: pk/loop#main', '  filer: pk/filer#main', ...manifestLines]);
  }

  test('a setting reaches every package with that param; args still win', () => {
    const dir = withTwoTrackers(['settings:', '  issue_tracker: github', 'args:', '  filer:', '    issue_tracker: linear']);
    sync(dir, quiet);
    const r = resolvedOf(dir);
    assert.equal(r.bindings.loop.issue_tracker, 'github');
    assert.equal(r.bindings.filer.issue_tracker, 'linear');
    assert.deepEqual(r.sources.loop, { issue_tracker: 'shared setting', round_cap: 'default' });
    assert.deepEqual(r.sources.filer, { issue_tracker: 'consumer argument' });
    assert.deepEqual(check(dir), []);
  });

  test('a setting of the wrong type for one package says how to fix it', () => {
    const dir = withTwoTrackers(['settings:', '  round_cap: lots']);
    assert.throws(() => sync(dir, quiet), /loop\.round_cap: expected an integer.*shared setting "round_cap".*under args/);
  });

  test('a setting no package declares is an error (likely a typo)', () => {
    const dir = withTwoTrackers(['settings:', '  issue_traker: github']);
    assert.throws(() => sync(dir, quiet), /setting "issue_traker": no package has a param by that name/);
  });

  test('an argument for a param the package does not declare is an error', () => {
    const dir = withTwoTrackers(['args:', '  filer:', '    issue_traker: github']);
    assert.throws(() => sync(dir, quiet), /args filer\.issue_traker: filer has no param "issue_traker" \(it declares issue_tracker\)/);
  });

  test('arguments for a package that is not in the graph are an error', () => {
    const dir = withTwoTrackers(['args:', '  flier:', '    issue_tracker: github']);
    assert.throws(() => sync(dir, quiet), /args flier: no dependency or package named "flier" \(known: filer, loop\)/);
  });

  test('arguments under a package name that its alias already gives are an error', () => {
    gh.commit('pk/filer', {
      'skills/file/SKILL.md': skill('file'),
      'skill-solidly.yml': 'name: filer-pkg\nexports:\n  file: skills/file\nparams:\n  issue_tracker: { type: string, default: none }\n',
    });
    const dir = consumerWith([
      'dependencies:', '  filer: pk/filer#main',
      'args:', '  filer:', '    issue_tracker: github', '  filer-pkg:', '    issue_tracker: linear',
    ]);
    assert.throws(() => sync(dir, quiet), /args filer-pkg: filer-pkg reads its arguments from args filer/);
  });

  test('an empty alias entry still lets the package-name entry give the arguments', () => {
    gh.commit('pk/filer', {
      'skills/file/SKILL.md': skill('file'),
      'skill-solidly.yml': 'name: filer-pkg\nexports:\n  file: skills/file\nparams:\n  issue_tracker: { type: string, default: none }\n',
    });
    const dir = consumerWith([
      'dependencies:', '  filer: pk/filer#main',
      'args:', '  filer:', '  filer-pkg:', '    issue_tracker: linear',
    ]);
    assert.equal(sync(dir, quiet).bindings['filer-pkg'].issue_tracker, 'linear');
    assert.deepEqual(check(dir), []);
  });

  test('check fails on an argument added for an unknown param', () => {
    const dir = withTwoTrackers([]);
    sync(dir, quiet);
    assert.deepEqual(check(dir), []);
    writeFileSync(
      join(dir, 'skill-solidly.yml'),
      ['dependencies:', '  loop: pk/loop#main', '  filer: pk/filer#main', 'args:', '  loop:', '    code_review: ./x', ''].join('\n'),
    );
    assert.match(check(dir).join('\n'), /args loop\.code_review: loop has no param "code_review" \(it declares issue_tracker, round_cap\)/);
  });

  test('check notices a changed setting', () => {
    const dir = withTwoTrackers(['settings:', '  issue_tracker: github']);
    sync(dir, quiet);
    writeFileSync(
      join(dir, 'skill-solidly.yml'),
      ['dependencies:', '  loop: pk/loop#main', '  filer: pk/filer#main', 'settings:', '  issue_tracker: linear', ''].join('\n'),
    );
    assert.match(check(dir).join('\n'), /bindings .* are stale/);
  });
});

describe('monorepos and the agent surface', () => {
  beforeEach(setupChain);

  /** pk/skills holds two packages: alpha (entry x, defaults to ../b's part) and beta (part y). */
  function monorepo() {
    gh.commit('pk/skills', {
      'a/skill-solidly.yml': [
        'name: alpha',
        'exports:',
        '  x: skills/x',
        'params:',
        '  helper: { type: skill, default: "../b/skills/y" }',
        '',
      ].join('\n'),
      'a/skills/x/SKILL.md': skill('x', 'Use the skill bound to `helper`.'),
      'b/skill-solidly.yml': [
        'name: beta',
        'parts:',
        '  y: skills/y',
        'params:',
        '  depth: { type: int, default: 2 }',
        '',
      ].join('\n'),
      'b/skills/y/SKILL.md': skill('y'),
    });
  }

  test('packages in one repo share one checkout; relative defaults stay in that repo', () => {
    monorepo();
    const dir = gh.consumer({ 'skill-solidly.yml': 'dependencies:\n  alpha: pk/skills/a#main\nenable:\n  - alpha:x\n' });
    sync(dir, quiet);
    assert.deepEqual(submodules(dir), ['skill-solidly/packages/pk-skills']);
    const r = resolvedOf(dir);
    assert.equal(r.packages.alpha.path, 'skill-solidly/packages/pk-skills/a');
    assert.equal(r.packages.beta.path, 'skill-solidly/packages/pk-skills/b');
    assert.equal(r.packages.alpha.sha, r.packages.beta.sha);
    assert.deepEqual(r.bindings.alpha, { helper: { skill: 'skill-solidly/packages/pk-skills/b/skills/y' } });
    assert.deepEqual(r.bindings.beta, { depth: 2 });
    assert.match(r.packages.beta.requestedBy[0], /alpha\.helper \(default\)/);
    assert.deepEqual(check(dir), []);
  });

  test('a part stays off the menu unless the consumer opts in', () => {
    monorepo();
    const base = 'dependencies:\n  alpha: pk/skills/a#main\nenable:\n';
    const dir = gh.consumer({ 'skill-solidly.yml': `${base}  - beta:y\n` });
    assert.throws(() => sync(dir, quiet), /beta:y: "y" is a building block \(a part\).*allow_part: true/);
    writeFileSync(join(dir, 'skill-solidly.yml'), `${base}  - { skill: beta:y, allow_part: true }\n`);
    sync(dir, quiet);
    assert.equal(existsSync(join(dir, '.claude/skills/y/SKILL.md')), true);
  });

  test('the consumer names, describes and limits invocation of its surface', () => {
    const dir = consumerWith([
      'targets: [claude, codex]',
      'dependencies:',
      '  loop: pk/loop#main',
      'enable:',
      '  - { skill: loop:round, as: review, description: "Handle a finished review round.", invocation: explicit }',
    ]);
    sync(dir, quiet);
    const w = read(dir, '.claude/skills/review/SKILL.md');
    assert.match(w, /^---\nname: review\ndescription: Handle a finished review round\.\ndisable-model-invocation: true\n---/);
    // Codex has no way to keep a skill off the model's own choices, so an explicit skill isn't written there.
    assert.equal(existsSync(join(dir, '.agents/skills/review')), false);
    assert.deepEqual(check(dir), []);
  });

  test('a consumer argument can name another dependency\'s skill as alias:skill', () => {
    monorepo();
    const dir = gh.consumer({
      'skill-solidly.yml': [
        'dependencies:',
        '  alpha: pk/skills/a#main',
        '  loop: pk/loop#main',
        'args:',
        '  alpha:',
        '    helper: loop:round',
        '',
      ].join('\n'),
      'AGENTS.md': '## Review Rules\n',
    });
    sync(dir, quiet);
    const r = resolvedOf(dir);
    assert.deepEqual(r.bindings.alpha.helper, { skill: 'skill-solidly/packages/pk-loop/skills/round' });
    assert.equal(r.packages.beta, undefined); // the replaced default's package is not wanted
  });

  test('a one-skill package can be its own skill folder (export ".")', () => {
    gh.commit('pk/flat', {
      'skills/solo/skill-solidly.yml': 'name: solo\nexports:\n  solo: .\n',
      'skills/solo/SKILL.md': skill('solo'),
      'skills/duo/skill-solidly.yml': 'name: duo\nexports:\n  duo-a: a\nparams:\n  partner: { type: skill, default: "../solo" }\n',
      'skills/duo/a/SKILL.md': skill('duo-a'),
    });
    const dir = gh.consumer({ 'skill-solidly.yml': 'dependencies:\n  duo: pk/flat/skills/duo#main\nenable:\n  - duo:duo-a\n' });
    sync(dir, quiet);
    const r = resolvedOf(dir);
    assert.deepEqual(r.bindings.duo.partner, { skill: 'skill-solidly/packages/pk-flat/skills/solo' });
    assert.equal(r.packages.solo.path, 'skill-solidly/packages/pk-flat/skills/solo');
    assert.match(read(dir, '.claude/skills/duo-a/SKILL.md'), /Read skill-solidly\/packages\/pk-flat\/skills\/duo\/a\/SKILL\.md/);
    assert.deepEqual(check(dir), []);
  });

  test('a relative reference may not leave its repo', () => {
    gh.commit('pk/escape', {
      'skill-solidly.yml': 'name: escape\nexports:\n  e: skills/e\nparams:\n  out: { type: skill, default: "../../elsewhere" }\n',
      'skills/e/SKILL.md': skill('e'),
    });
    const dir = gh.consumer({ 'skill-solidly.yml': 'dependencies:\n  escape: pk/escape#main\n' });
    assert.throws(() => sync(dir, quiet), /leaves its repo/);
  });
});

describe('registry versions and precedence', () => {
  beforeEach(setupChain);

  /** up/moving: a skill that moved folders between two commits; the registry knows both layouts. */
  function moving() {
    const v1 = gh.commit('up/moving', { 'old/thing/SKILL.md': skill('thing') });
    const v2 = gh.commit('up/moving', { 'new/thing/SKILL.md': skill('thing'), 'old/thing/SKILL.md': '' });
    writeFileSync(
      join(process.env.SKILL_SOLIDLY_REGISTRY, 'up', 'moving.yml'),
      [
        'name: moving',
        'versions:',
        `  - from: ${v1}`,
        '    exports: { thing: old/thing }',
        `  - from: ${v2}`,
        '    exports: { thing: new/thing }',
        '',
      ].join('\n'),
    );
    return { v1, v2 };
  }

  test('the registry block for the commit in use wins', () => {
    const { v1, v2 } = moving();
    for (const [sha, path] of [[v1, 'old/thing'], [v2, 'new/thing']]) {
      const dir = gh.consumer({ 'skill-solidly.yml': `dependencies:\n  moving: up/moving#${sha}\nenable:\n  - moving:thing\n` });
      sync(dir, quiet);
      const r = resolvedOf(dir);
      assert.equal(r.packages.moving.registryVersion, sha);
      assert.match(read(dir, '.claude/skills/thing/SKILL.md'), new RegExp(`up-moving/${path}/SKILL\\.md`));
      assert.deepEqual(check(dir), []);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a package's own manifest beats the registry entry", () => {
    moving();
    gh.commit('up/moving', {
      'skill-solidly.yml': 'name: moving\nexports:\n  thing: new/thing\n  extra: new/extra\n',
      'new/extra/SKILL.md': skill('extra'),
    });
    const dir = gh.consumer({ 'skill-solidly.yml': 'dependencies:\n  moving: up/moving#main\nenable:\n  - moving:extra\n' });
    sync(dir, quiet);
    assert.equal(resolvedOf(dir).packages.moving.manifest, 'package');
    assert.equal(resolvedOf(dir).packages.moving.registryVersion, undefined);
    assert.deepEqual(check(dir), []);
  });

  test("the consumer's extension is overlaid on whichever manifest is used", () => {
    const { v2 } = moving();
    gh.commit('up/moving', { 'new/bonus/SKILL.md': skill('bonus') });
    const dir = gh.consumer({
      'skill-solidly.yml': [
        'dependencies:',
        '  moving: up/moving#main',
        'enable:',
        '  - moving:thing',
        '  - moving:bonus',
        'extensions:',
        '  up/moving:',
        '    exports: { bonus: new/bonus }',
        '',
      ].join('\n'),
    });
    sync(dir, quiet);
    const r = resolvedOf(dir);
    assert.equal(r.packages.moving.manifest, 'registry + consumer extension');
    assert.equal(r.packages.moving.registryVersion, v2);
    assert.equal(existsSync(join(dir, '.claude/skills/thing/SKILL.md')), true);
    assert.equal(existsSync(join(dir, '.claude/skills/bonus/SKILL.md')), true);
  });
});

describe('version conflicts', () => {
  beforeEach(() => {
    gh = fakeGithub();
    delete process.env.SKILL_SOLIDLY_REGISTRY;
  });

  const lib = (name, dep) =>
    `name: ${name}\nexports:\n  ${name}: skills/${name}\ndependencies:\n  shared: ${dep}\n`;

  test('the newer of two commits on one line of history wins', () => {
    const old = gh.commit('up/shared', { 'README.md': 'v1' });
    const newer = gh.commit('up/shared', { 'README.md': 'v2' });
    gh.commit('pk/a', { 'skills/a/SKILL.md': skill('a'), 'skill-solidly.yml': lib('a', `up/shared#${old}`) });
    gh.commit('pk/b', { 'skills/b/SKILL.md': skill('b'), 'skill-solidly.yml': lib('b', `up/shared#${newer}`) });
    const dir = gh.consumer({ 'skill-solidly.yml': 'dependencies:\n  a: pk/a#main\n  b: pk/b#main\n' });
    sync(dir, quiet);
    assert.equal(resolvedOf(dir).packages.shared.sha, newer);
    assert.equal(resolvedOf(dir).packages.shared.requestedBy.length, 2);
  });

  test('diverged commits fail and ask for a pin; a pin wins', () => {
    const root = gh.commit('up/shared', { 'README.md': 'v1' });
    const left = gh.commit('up/shared', { 'README.md': 'left' });
    const right = gh.branchFrom('up/shared', root, 'right', { 'README.md': 'right' });
    gh.commit('pk/a', { 'skills/a/SKILL.md': skill('a'), 'skill-solidly.yml': lib('a', `up/shared#${left}`) });
    gh.commit('pk/b', { 'skills/b/SKILL.md': skill('b'), 'skill-solidly.yml': lib('b', `up/shared#${right}`) });
    const dir = gh.consumer({ 'skill-solidly.yml': 'dependencies:\n  a: pk/a#main\n  b: pk/b#main\n' });
    assert.throws(() => sync(dir, quiet), /diverged commits[\s\S]*pins:/);
    writeFileSync(
      join(dir, 'skill-solidly.yml'),
      `dependencies:\n  a: pk/a#main\n  b: pk/b#main\npins:\n  up/shared: ${right}\n`,
    );
    sync(dir, quiet);
    assert.equal(resolvedOf(dir).packages.shared.sha, right);
  });

  test('check notices a manifest that asks for a commit other than the recorded one', () => {
    const v1 = gh.commit('up/shared', {
      'README.md': 'v1',
      'skills/s/SKILL.md': skill('s'),
      'skill-solidly.yml': 'name: shared\nexports:\n  s: skills/s\n',
    });
    const v2 = gh.commit('up/shared', { 'README.md': 'v2' });
    const manifest = (ref) => `dependencies:\n  shared: up/shared#${ref}\nenable:\n  - shared:s\n`;
    const dir = gh.consumer({ 'skill-solidly.yml': manifest(v1) });
    sync(dir, quiet);
    assert.deepEqual(resolvedOf(dir).checkouts['up/shared'].requested, [v1]);
    assert.deepEqual(check(dir), []);
    // A bump of the SHA that skipped sync: gitlink, resolved.json and wrappers all still agree.
    writeFileSync(join(dir, 'skill-solidly.yml'), manifest(v2));
    assert.match(check(dir).join('\n'), /up\/shared: the manifests now ask for .* was resolved for/);
    // So does a pin added since, and a ref changed to a branch.
    writeFileSync(join(dir, 'skill-solidly.yml'), `${manifest(v1)}pins:\n  up/shared: ${v2}\n`);
    assert.match(check(dir).join('\n'), /pins: /);
    writeFileSync(join(dir, 'skill-solidly.yml'), manifest('main'));
    assert.match(check(dir).join('\n'), /ask for main/);
    // Synced again, it passes.
    sync(dir, quiet);
    assert.deepEqual(check(dir), []);
    // A resolved.json from before `requested` was recorded asks for a sync.
    const r = resolvedOf(dir);
    delete r.checkouts['up/shared'].requested;
    writeFileSync(join(dir, 'skill-solidly/resolved.json'), JSON.stringify(r, null, 2));
    assert.match(check(dir).join('\n'), /doesn't record what it was asked for/);
  });

  test('check notices one of two requests moving to a descendant of the recorded commit', () => {
    const v1 = gh.commit('up/two', {
      'a/skill-solidly.yml': 'name: a\nexports:\n  a: s\n',
      'a/s/SKILL.md': skill('a'),
      'b/skill-solidly.yml': 'name: b\nexports:\n  b: s\n',
      'b/s/SKILL.md': skill('b'),
    });
    const v2 = gh.commit('up/two', { 'README.md': 'v2' });
    const manifest = (a, b) => `dependencies:\n  a: up/two/a#${a}\n  b: up/two/b#${b}\nenable:\n  - a:a\n  - b:b\n`;
    const dir = gh.consumer({ 'skill-solidly.yml': manifest(v1, v1) });
    sync(dir, quiet);
    assert.equal(resolvedOf(dir).checkouts['up/two'].sha, v1);
    // b still asks for the recorded v1, but sync would now choose v2 (the ancestor rule).
    writeFileSync(join(dir, 'skill-solidly.yml'), manifest(v2, v1));
    assert.match(check(dir).join('\n'), /up\/two: the manifests now ask for/);
    sync(dir, quiet);
    assert.equal(resolvedOf(dir).checkouts['up/two'].sha, v2);
    assert.deepEqual(check(dir), []);
  });

  test('check passes a commit a dependency asked for, newer than the consumer asks', () => {
    const old = gh.commit('up/shared', {
      'skill-solidly.yml': 'name: shared\nexports:\n  s: skills/s\n',
      'skills/s/SKILL.md': skill('s'),
    });
    const newer = gh.commit('up/shared', { 'README.md': 'v2' });
    gh.commit('pk/a', { 'skills/a/SKILL.md': skill('a'), 'skill-solidly.yml': lib('a', `up/shared#${newer}`) });
    const dir = gh.consumer({
      'skill-solidly.yml': `dependencies:\n  shared: up/shared#${old}\n  a: pk/a#main\nenable:\n  - shared:s\n`,
    });
    sync(dir, quiet);
    assert.equal(resolvedOf(dir).checkouts['up/shared'].sha, newer);
    assert.deepEqual(check(dir), []);
  });
});

describe('check', () => {
  beforeEach(setupChain);

  test('fails on a hand-edited generated block', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    const path = join(dir, '.agents/skills/round/SKILL.md');
    writeFileSync(path, readFileSync(path, 'utf8').replace('- reviewer:', '- reviewer (edited):'));
    assert.match(check(dir).join('\n'), /\.agents\/skills\/round\/SKILL\.md: generated block differs/);
  });

  test('fails when a peer is missing', () => {
    const dir = consumerWith(baseManifest, { 'AGENTS.md': '# Repo\n' });
    sync(dir, quiet);
    assert.match(check(dir).join('\n'), /loop needs a "Review Rules" section in AGENTS\.md/);
  });

  test('fails on a submodule nothing needs, and sync --prune removes it', () => {
    const dir = consumerWith(baseManifest, { 'skills/mine/SKILL.md': skill('mine') });
    sync(dir, quiet);
    writeFileSync(
      join(dir, 'skill-solidly.yml'),
      [...baseManifest, 'args:', '  loop:', '    reviewer: ./skills/mine', ''].join('\n'),
    );
    sync(dir, quiet);
    assert.match(check(dir).join('\n'), /skill-solidly\/packages\/pk-reviewer: submodule not explained/);
    sync(dir, { ...quiet, prune: true });
    assert.deepEqual(submodules(dir), ['skill-solidly/packages/pk-loop']);
    assert.deepEqual(check(dir), []);
  });

  test('fails when the manifest changed without a sync', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    writeFileSync(join(dir, 'skill-solidly.yml'), [...baseManifest, 'args:', '  loop:', '    round_cap: 2', ''].join('\n'));
    assert.match(check(dir).join('\n'), /bindings .* are stale/);
  });
});

describe('sync --frozen', () => {
  beforeEach(setupChain);

  test('a fresh clone gets exactly the recorded packages and passes check', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'sync');
    const clone = join(gh.tmp, 'clone');
    sh(gh.tmp, 'clone', '-q', dir, clone);
    assert.equal(existsSync(join(clone, 'skill-solidly/packages/pk-loop/skills')), false);
    syncFrozen(clone, quiet);
    assert.equal(existsSync(join(clone, 'skill-solidly/packages/up-finder/skills/find/SKILL.md')), true);
    assert.deepEqual(check(clone), []);
  });
});

describe('one shared skills folder (.claude/skills -> .agents/skills)', () => {
  beforeEach(setupChain);

  const claudeDir = (dir) => mkdirSync(join(dir, '.claude'), { recursive: true });

  test('writes each wrapper once, in the shared folder, and leaves hand-made skills alone', () => {
    const dir = consumerWith(baseManifest, { '.agents/skills/mine/SKILL.md': skill('mine') });
    claudeDir(dir);
    symlinkSync('../.agents/skills', join(dir, '.claude/skills'));
    sync(dir, quiet);
    assert.equal(lstatSync(join(dir, '.agents/skills/round')).isDirectory(), true);
    assert.match(read(dir, '.agents/skills/round/SKILL.md'), /Read skill-solidly\/packages\/pk-loop\/skills\/round\/SKILL\.md/);
    assert.equal(read(dir, '.agents/skills/mine/SKILL.md'), skill('mine'));
    assert.deepEqual(resolvedOf(dir).wrappers, ['.agents/skills/round/SKILL.md']);
    assert.deepEqual(check(dir), []);
  });

  test('an explicit skill keeps disable-model-invocation in the shared file; claude: import is refused', () => {
    const manifest = [...baseManifest.slice(0, -1), '  - { skill: loop:round, invocation: explicit }'];
    const dir = consumerWith(manifest);
    claudeDir(dir);
    symlinkSync('../.agents/skills', join(dir, '.claude/skills'));
    sync(dir, quiet);
    assert.match(read(dir, '.agents/skills/round/SKILL.md'), /disable-model-invocation: true/);
    assert.deepEqual(check(dir), []);

    writeFileSync(join(dir, 'skill-solidly.yml'), [...baseManifest.slice(0, -1), '  - { skill: loop:round, claude: import }', ''].join('\n'));
    assert.throws(() => sync(dir, quiet), /claude: import needs its own \.claude\/skills folder/);
  });

  test('moving from per-skill links to one linked folder keeps the wrapper', () => {
    const dir = consumerWith(baseManifest);
    sync(dir, quiet);
    assert.equal(lstatSync(join(dir, '.claude/skills/round')).isSymbolicLink(), true);
    rmSync(join(dir, '.claude/skills'), { recursive: true });
    symlinkSync('../.agents/skills', join(dir, '.claude/skills'));
    sync(dir, quiet);
    assert.equal(lstatSync(join(dir, '.agents/skills/round')).isDirectory(), true);
    assert.match(read(dir, '.agents/skills/round/SKILL.md'), /Read skill-solidly/);
    assert.deepEqual(check(dir), []);
  });

});

describe('local packages (in the consumer repo)', () => {
  beforeEach(setupChain);

  const localManifest = [
    'targets: [claude, codex]',
    'dependencies:',
    '  body: ./agent-skills/pr-body',
    'enable:',
    '  - body:pr-body',
  ];
  const localFiles = {
    'agent-skills/pr-body/SKILL.md': skill('pr-body', 'Write the body with the skill bound to `upstream`.'),
    'agent-skills/pr-body/template.md': '# Template\n',
    'agent-skills/pr-body/skill-solidly.yml': [
      'name: pr-body',
      'exports:',
      '  pr-body: .',
      'params:',
      `  upstream: { type: skill, default: "up/finder/skills/find#${'FINDER'}" }`,
      '  template: { type: file, default: "./template.md" }',
      '  helper: { type: skill, default: "../helper" }',
      'dependencies:',
      '  helper: ../helper',
      '',
    ].join('\n'),
    'agent-skills/helper/SKILL.md': skill('helper'),
    'agent-skills/helper/skill-solidly.yml': 'name: helper\nparts:\n  helper: .\nparams:\n  tone: { type: string, default: plain }\n',
  };
  const filesWith = (sha) =>
    Object.fromEntries(Object.entries(localFiles).map(([k, v]) => [k, v.replace('FINDER', sha)]));

  test('a ./path dependency is a package in the consumer tree: no checkout, relative refs stay in the repo', () => {
    const dir = consumerWith(localManifest, filesWith(finderSha));
    sync(dir, quiet);
    // Only the remote default is fetched; the local packages are read in place.
    assert.deepEqual(submodules(dir), ['skill-solidly/packages/up-finder']);
    const r = resolvedOf(dir);
    assert.deepEqual(r.packages['pr-body'], {
      local: true,
      path: 'agent-skills/pr-body',
      manifest: 'local package',
      requestedBy: ['(consumer) body', 'pr-body.template (default)'],
    });
    assert.equal(r.packages.helper.path, 'agent-skills/helper');
    assert.deepEqual(r.bindings['pr-body'], {
      upstream: { skill: 'skill-solidly/packages/up-finder/skills/find' },
      template: { file: 'agent-skills/pr-body/template.md' },
      helper: { skill: 'agent-skills/helper' },
    });
    assert.deepEqual(r.bindings.helper, { tone: 'plain' });
    const w = read(dir, '.agents/skills/pr-body/SKILL.md');
    assert.match(w, /Read agent-skills\/pr-body\/SKILL\.md and follow it/);
    assert.match(w, /- upstream: skill-solidly\/packages\/up-finder\/skills\/find/);
    assert.deepEqual(check(dir), []);
  });

  test('a consumer argument still replaces a local package default', () => {
    const dir = consumerWith(
      [...localManifest, 'args:', '  body:', '    upstream: ./agent-skills/helper'],
      filesWith(finderSha),
    );
    sync(dir, quiet);
    assert.deepEqual(submodules(dir), []);
    assert.deepEqual(resolvedOf(dir).bindings['pr-body'].upstream, { skill: 'agent-skills/helper' });
    assert.deepEqual(check(dir), []);
  });

  test('a local dependency needs its manifest, and may not leave the repo', () => {
    const dir = consumerWith(['targets: [claude]', 'dependencies:', '  x: ./nowhere'], {});
    assert.throws(() => sync(dir, quiet), /\.\/nowhere has no skill-solidly\.yml/);
    writeFileSync(join(dir, 'skill-solidly.yml'), 'targets: [claude]\ndependencies:\n  x: ../outside\n');
    assert.throws(() => sync(dir, quiet), /leaves its repo/);
  });

  test('check notices a local package whose manifest changed', () => {
    const dir = consumerWith(localManifest, filesWith(finderSha));
    sync(dir, quiet);
    writeFileSync(
      join(dir, 'agent-skills/helper/skill-solidly.yml'),
      'name: helper\nparts:\n  helper: .\nparams:\n  tone: { type: string, default: warm }\n',
    );
    assert.match(check(dir).join('\n'), /bindings in skill-solidly\/resolved\.json are stale/);
  });
});

describe('vendored workflows', () => {
  const template = [
    'name: Loop review',
    'on:',
    '  workflow_call:',
    'jobs:',
    '  review:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - run: git submodule update --init --depth 1 -- {{skill-solidly checkouts}}',
    '      - run: node {{skill-solidly path loop}}/scripts/helper.mjs --reviewer {{skill-solidly binding loop reviewer}}',
    '      - run: echo "cap {{skill-solidly binding loop round_cap}} finder {{skill-solidly binding? reviewer finder}} none [{{skill-solidly binding? nope x}}]"',
    '      - run: echo "${{ github.repository }}"',
    '',
  ].join('\n');

  beforeEach(() => {
    setupChain();
    gh.commit('pk/loop', {
      'workflows/review.yml': template,
      'workflows/bad.yml': 'on: push\njobs: {x: {runs-on: "{{skill-solidly binding loop base_branch}}"}}\n',
      'skill-solidly.yml': [
        'name: loop',
        'exports:',
        '  round: skills/round',
        'params:',
        '  base_branch: { type: string, default: main }',
        '  round_cap: { type: int, default: 5 }',
        '  reviewer: { type: skill, default: "pk/reviewer#main" }',
        'workflows:',
        '  review: workflows/review.yml',
        '  bad: workflows/bad.yml',
        'peers:',
        '  - { kind: agents-md-section, section: Review Rules }',
        '',
      ].join('\n'),
    });
  });

  const withWorkflow = (...more) => [...baseManifest, 'workflows:', '  loop:review: .github/workflows/loop-review.yml', ...more];

  test('sync renders the template into the consumer, with a header, and check passes', () => {
    const dir = consumerWith(withWorkflow());
    sync(dir, quiet);
    const w = read(dir, '.github/workflows/loop-review.yml');
    assert.match(w, /^# skill-solidly:generated from loop's workflow "review" \(pk\/loop@[0-9a-f]{12}:workflows\/review\.yml\)\.\n# Don't edit this file/);
    assert.match(w, /-- skill-solidly\/packages\/pk-loop skill-solidly\/packages\/pk-reviewer skill-solidly\/packages\/up-finder\n/);
    assert.match(w, /node skill-solidly\/packages\/pk-loop\/scripts\/helper\.mjs --reviewer skill-solidly\/packages\/pk-reviewer\/skills\/reviewer/);
    assert.match(w, /cap 5 finder skill-solidly\/packages\/up-finder\/skills\/find none \[\]/);
    // Actions expressions are the template's own text, untouched.
    assert.match(w, /echo "\$\{\{ github\.repository \}\}"/);
    assert.deepEqual(resolvedOf(dir).workflows, {
      '.github/workflows/loop-review.yml': { package: 'loop', workflow: 'review', template: 'skill-solidly/packages/pk-loop/workflows/review.yml' },
    });
    assert.deepEqual(check(dir), []);
  });

  test('an argument flows into the rendered workflow, and check notices a skipped sync', () => {
    const dir = consumerWith(withWorkflow());
    sync(dir, quiet);
    writeFileSync(join(dir, 'skill-solidly.yml'), [...withWorkflow('args:', '  loop:', '    round_cap: 8'), ''].join('\n'));
    assert.match(check(dir).join('\n'), /\.github\/workflows\/loop-review\.yml: differs from what sync writes/);
    sync(dir, quiet);
    assert.match(read(dir, '.github/workflows/loop-review.yml'), /cap 8 /);
    assert.deepEqual(check(dir), []);
  });

  test('check fails on a hand-edited or missing vendored workflow', () => {
    const dir = consumerWith(withWorkflow());
    sync(dir, quiet);
    const path = join(dir, '.github/workflows/loop-review.yml');
    writeFileSync(path, readFileSync(path, 'utf8').replace('runs-on: ubuntu-latest', 'runs-on: self-hosted'));
    assert.match(check(dir).join('\n'), /loop-review\.yml: differs from what sync writes/);
    rmSync(path);
    assert.match(check(dir).join('\n'), /loop-review\.yml: vendored workflow missing/);
  });

  test("sync never overwrites a workflow it didn't write, and removes one no longer wanted", () => {
    const mine = consumerWith(withWorkflow(), { '.github/workflows/loop-review.yml': 'name: mine\n' });
    assert.throws(() => sync(mine, quiet), /loop-review\.yml is a workflow skill-solidly did not write/);
    assert.equal(read(mine, '.github/workflows/loop-review.yml'), 'name: mine\n');

    gh = null;
    setupChain();
    gh.commit('pk/loop', {
      'workflows/review.yml': template,
      'skill-solidly.yml': read(join(gh.tmp, 'work', 'pk', 'loop'), 'skill-solidly.yml') + 'workflows:\n  review: workflows/review.yml\n',
    });
    const dir = consumerWith(withWorkflow(), { '.github/workflows/ci.yml': 'name: ci\n' });
    sync(dir, quiet);
    writeFileSync(join(dir, 'skill-solidly.yml'), [...baseManifest, ''].join('\n'));
    sync(dir, quiet);
    assert.equal(existsSync(join(dir, '.github/workflows/loop-review.yml')), false);
    assert.equal(read(dir, '.github/workflows/ci.yml'), 'name: ci\n');
    assert.deepEqual(resolvedOf(dir).workflows, {});
    assert.deepEqual(check(dir), []);
  });

  test('a value that is not a plain path or word never reaches the workflow', () => {
    const dir = consumerWith([
      ...baseManifest,
      'workflows:',
      '  loop:bad: .github/workflows/bad.yml',
      'args:',
      '  loop:',
      '    base_branch: "${{ secrets.TOKEN }}"',
    ]);
    assert.throws(() => sync(dir, quiet), /would put "\$\{\{ secrets\.TOKEN \}\}" into the workflow/);
    assert.equal(existsSync(join(dir, '.github/workflows/bad.yml')), false);
  });

  test('an unknown workflow, a bad file path and an unknown placeholder are errors', () => {
    const unknown = consumerWith([...baseManifest, 'workflows:', '  loop:nope: .github/workflows/x.yml']);
    assert.throws(() => sync(unknown, quiet), /workflows loop:nope: loop has no workflow "nope" \(it has review, bad\)/);

    setupChain();
    const outside = consumerWith([...baseManifest, 'workflows:', '  loop:review: workflows/x.yml']);
    assert.throws(() => sync(outside, quiet), /the file must be \.github\/workflows\/<name>\.yml/);

    setupChain();
    gh.commit('pk/loop', {
      'workflows/review.yml': 'x: "{{skill-solidly secret TOKEN}}"\n',
      'skill-solidly.yml': read(join(gh.tmp, 'work', 'pk', 'loop'), 'skill-solidly.yml') + 'workflows:\n  review: workflows/review.yml\n',
    });
    const odd = consumerWith(withWorkflow());
    assert.throws(() => sync(odd, quiet), /\{\{skill-solidly secret TOKEN\}\} is not a placeholder skill-solidly knows/);
  });
});
