// Thin wrappers around the git CLI. Everything the composer does to a repo
// goes through here, so it is easy to see that sync only fetches and checks
// out: no package code ever runs.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Map a GitHub owner/repo to a clone URL. Tests point this at local repos. */
export function repoUrl(repo) {
  const base = process.env.SKILL_SOLIDLY_GITHUB_BASE ?? 'https://github.com';
  return `${base.replace(/\/$/, '')}/${repo}.git`;
}

function fileProtocolArgs(url) {
  // git refuses file:// submodules unless allowed; only tests use them.
  return url && url.startsWith('file://') ? ['-c', 'protocol.file.allow=always'] : [];
}

export function git(cwd, args, { url, allowFail = false, maxBuffer } = {}) {
  try {
    return execFileSync('git', [...fileProtocolArgs(url), ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(maxBuffer ? { maxBuffer } : {}),
    }).trim();
  } catch (err) {
    if (allowFail) return null;
    const stderr = err.stderr?.toString().trim();
    throw new Error(`git ${args.join(' ')} failed in ${cwd}${stderr ? `:\n${stderr}` : ''}`);
  }
}

export const isSha = (ref) => /^[0-9a-f]{40}$/.test(ref);

/** Resolve a branch, tag or SHA on a remote to a full commit SHA. */
export function resolveRemoteRef(repo, ref) {
  if (isSha(ref)) return ref;
  const url = repoUrl(repo);
  const out = git(process.cwd(), ['ls-remote', url, ref, `refs/tags/${ref}^{}`], { url });
  const lines = out.split('\n').filter(Boolean).map((l) => l.split('\t'));
  // Prefer a peeled tag (the commit), then an exact branch or tag match.
  const peeled = lines.find(([, name]) => name === `refs/tags/${ref}^{}`);
  const exact = lines.find(([, name]) => name === `refs/heads/${ref}` || name === `refs/tags/${ref}`);
  const hit = peeled ?? exact ?? lines[0];
  if (!hit) {
    throw new Error(`${repo}: ref "${ref}" not found on ${url}`);
  }
  return hit[0];
}

/** The commit a submodule path is pinned to in the index, or null. */
export function gitlink(root, path) {
  const out = git(root, ['ls-files', '-s', '--', path], { allowFail: true });
  if (!out) return null;
  const [mode, sha] = out.split(/\s+/);
  return mode === '160000' ? sha : null;
}

/** Make sure `path` is a submodule of `root` checked out at `sha`. */
export function ensureSubmodule(root, path, repo, sha) {
  const url = repoUrl(repo);
  if (!gitlink(root, path)) {
    // `git submodule add` refuses to run when .gitmodules is tracked but
    // missing from the working tree (e.g. staged for deletion); give it one.
    if (!existsSync(join(root, '.gitmodules'))) writeFileSync(join(root, '.gitmodules'), '');
    git(root, ['submodule', 'add', '--force', '--depth', '1', url, path], { url });
  }
  const sub = `${root}/${path}`;
  if (git(sub, ['rev-parse', 'HEAD'], { allowFail: true }) !== sha) {
    git(sub, ['fetch', '--depth', '1', 'origin', sha], { url });
    git(sub, ['checkout', '--quiet', '--detach', sha]);
  }
  git(root, ['add', path]);
}

/** Is `a` an ancestor of `b`? Fetches enough history in the submodule to tell. */
export function isAncestor(subDir, repo, a, b) {
  const url = repoUrl(repo);
  // Packages are cloned shallow; the ancestry question needs their history
  // (commits and trees only, no file contents).
  git(subDir, ['fetch', '--filter=blob:none', '--unshallow', 'origin'], { url, allowFail: true });
  git(subDir, ['fetch', '--filter=blob:none', 'origin', a, b], { url, allowFail: true });
  return git(subDir, ['merge-base', '--is-ancestor', a, b], { allowFail: true }) !== null;
}

/** Initialize exactly these submodule paths at their recorded gitlinks. */
export function initSubmodules(root, paths) {
  if (paths.length === 0) return;
  const urls = paths.map((p) => git(root, ['config', '-f', '.gitmodules', '--get', `submodule.${p}.url`], { allowFail: true }));
  const url = urls.find((u) => u?.startsWith('file://'));
  git(root, ['submodule', 'update', '--init', '--depth', '1', '--', ...paths], { url });
}

/** Submodule paths registered under a prefix. */
export function submodulesUnder(root, prefix) {
  const out = git(root, ['ls-files', '-s', '--', prefix], { allowFail: true }) ?? '';
  return out
    .split('\n')
    .filter((l) => l.startsWith('160000'))
    .map((l) => l.split('\t')[1]);
}

/** A remote's default branch and its head commit. */
export function remoteHead(repo) {
  const url = repoUrl(repo);
  const out = git(process.cwd(), ['ls-remote', '--symref', url, 'HEAD'], { url });
  const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(out)?.[1];
  const sha = /^([0-9a-f]{40})\tHEAD$/m.exec(out)?.[1];
  if (!branch || !sha) throw new Error(`${repo}: can't tell the default branch of ${url}`);
  return { branch, sha };
}

/**
 * The commits between two commits of a checkout: `added` are in `to` but not
 * `from` (`from..to`), `dropped` the reverse (non-empty when `to` isn't a
 * descendant). Fetches the history it needs: commits and trees, no file contents.
 * When that history can't be had (a fetch failed, the checkout is still
 * shallow, a commit is missing), returns `{ unavailable: <why> }` instead of
 * lists git would compute from a cut-off history.
 */
export function commitRange(subDir, repo, from, to) {
  const url = repoUrl(repo);
  if (git(subDir, ['rev-parse', '--is-shallow-repository'], { allowFail: true }) === 'true') {
    git(subDir, ['fetch', '--filter=blob:none', '--unshallow', 'origin'], { url, allowFail: true });
  }
  const has = (sha) => git(subDir, ['cat-file', '-e', `${sha}^{commit}`], { allowFail: true }) !== null;
  const missing = [from, to].filter((sha) => !has(sha));
  if (missing.length) git(subDir, ['fetch', '--filter=blob:none', 'origin', ...missing], { url, allowFail: true });
  if (git(subDir, ['rev-parse', '--is-shallow-repository'], { allowFail: true }) !== 'false') {
    return { added: [], dropped: [], unavailable: `couldn't fetch the full history of ${repo}` };
  }
  const gone = [from, to].filter((sha) => !has(sha));
  if (gone.length) return { added: [], dropped: [], unavailable: `${gone.map((s) => s.slice(0, 12)).join(', ')} not found in ${repo}` };
  const log = (range) => git(subDir, ['log', '--no-decorate', '--format=%h %s', range], { allowFail: true });
  const added = log(`${from}..${to}`);
  const dropped = log(`${to}..${from}`);
  if (added === null || dropped === null) return { added: [], dropped: [], unavailable: `git log failed in ${repo}` };
  const lines = (out) => out.split('\n').filter(Boolean);
  return { added: lines(added), dropped: lines(dropped) };
}

/**
 * Does the remote have this commit? ls-remote lists only refs, so fetch the
 * commit alone (no history, no files) into a scratch repo and see.
 */
export function remoteHasCommit(repo, sha) {
  const url = repoUrl(repo);
  const dir = mkdtempSync(join(tmpdir(), 'skill-solidly-commit-'));
  try {
    git(dir, ['init', '-q', '--bare']);
    return git(dir, ['fetch', '-q', '--depth', '1', '--filter=blob:none', url, sha], { url, allowFail: true }) !== null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What <path> is at a commit of a checkout: 'blob', 'tree' or 'commit' (a
 * gitlink), or null when it isn't there. Reads only trees, so it needs no
 * file contents.
 */
export function objectType(subDir, sha, path) {
  const out = git(subDir, ['ls-tree', '--full-tree', sha, '--', path], { allowFail: true });
  return out ? out.split(/\s+/)[1] : null;
}

/**
 * One file's diff between two commits of a checkout (`git diff <from> <to> --
 * <path>`), with no external diff driver or text conversion. Fetches the
 * blobs it needs on demand from the checkout's own remote. Its output may be
 * up to DIFF_MAX bytes (not the 1 MiB default). null when git can't produce
 * it (larger than that, or the blobs can't be fetched): bump calls this after
 * the update is done, so it reports, never throws.
 */
export const DIFF_MAX = 16 * 1024 * 1024;
export function fileDiff(subDir, repo, from, to, path, { maxBuffer = DIFF_MAX } = {}) {
  const url = repoUrl(repo);
  return git(subDir, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', from, to, '--', path], { url, allowFail: true, maxBuffer });
}
