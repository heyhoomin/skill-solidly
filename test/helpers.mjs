// Test fixtures: local bare repos standing in for GitHub, and a consumer repo.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export function sh(cwd, ...args) {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
  }).trim();
}

function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
}

/** A fake GitHub: `base/owner/repo.git` bare repos, served via SKILL_SOLIDLY_GITHUB_BASE. */
export function fakeGithub() {
  const tmp = mkdtempSync(join(tmpdir(), 'skill-solidly-'));
  const base = join(tmp, 'github');
  const work = join(tmp, 'work');
  mkdirSync(base);
  mkdirSync(work);
  process.env.SKILL_SOLIDLY_GITHUB_BASE = `file://${base}`;
  const repos = {};

  /** Create or extend a repo; returns the new commit's SHA. */
  const commit = (repo, files, { branch = 'main', tag } = {}) => {
    const dir = join(work, repo);
    if (!repos[repo]) {
      mkdirSync(dir, { recursive: true });
      sh(dir, 'init', '-q', '-b', branch);
      const bare = join(base, `${repo}.git`);
      mkdirSync(dirname(bare), { recursive: true });
      sh(tmp, 'init', '-q', '--bare', '-b', branch, bare);
      sh(dir, 'remote', 'add', 'origin', bare);
      repos[repo] = dir;
    }
    write(dir, files);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', `commit ${Object.keys(files).join(' ')}`);
    if (tag) sh(dir, 'tag', tag);
    sh(dir, 'push', '-q', 'origin', `HEAD:${branch}`, ...(tag ? [tag] : []));
    return sh(dir, 'rev-parse', 'HEAD');
  };

  /** Branch a repo off an earlier commit, to make diverged history. */
  const branchFrom = (repo, sha, branch, files) => {
    sh(repos[repo], 'checkout', '-q', '-b', branch, sha);
    const out = commit(repo, files, { branch });
    sh(repos[repo], 'checkout', '-q', 'main');
    return out;
  };

  const consumer = (files) => {
    const dir = join(tmp, 'consumer');
    mkdirSync(dir);
    sh(dir, 'init', '-q', '-b', 'main');
    write(dir, files);
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'consumer');
    return dir;
  };

  return { tmp, base, commit, branchFrom, consumer, write };
}

export const skill = (name, body = 'Do the thing.') => `---\nname: ${name}\ndescription: ${name} skill\n---\n${body}\n`;
export { write };
