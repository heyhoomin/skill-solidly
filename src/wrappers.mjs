// Generated wrappers: the only files that put a skill on an agent's menu. The
// consumer decides that surface (which skills, their names, descriptions and
// invocation); everything else stays a building block the agent never sees.
// Each wrapper has a generated block (rewritten by sync) and a consumer block
// below it that the composer never touches.
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import YAML from 'yaml';
import { RESOLVED, skillFrontmatter, TARGETS } from './manifest.mjs';

export const BEGIN = '<!-- skill-solidly:generated begin -->';
export const END = '<!-- skill-solidly:generated end -->';
const CONSUMER_DEFAULT = '\n<!-- Notes for this repo go below this line; skill-solidly never changes them. -->\n';

function describe(value) {
  if (Array.isArray(value)) return value.map(describe).join(', ');
  if (value === null) return '(none: the skill uses its own default behaviour)';
  if (value && typeof value === 'object') return value.skill ?? value.file ?? JSON.stringify(value);
  return String(value);
}

/** The generated frontmatter and block for one enabled skill. */
export function renderWrapper(root, resolved, entry, target) {
  const fm = skillFrontmatter(join(root, entry.skillDir, 'SKILL.md')) ?? {};
  const frontmatter = { name: entry.as, description: entry.description ?? fm.description ?? `${entry.package}: ${entry.skill}` };
  if (entry.invocation === 'explicit' && target === 'claude') frontmatter['disable-model-invocation'] = true;

  const lines = [
    BEGIN,
    `Read ${entry.skillDir}/SKILL.md and follow it. This wrapper only binds its parameters.`,
    `Package: ${entry.package}, installed at ${entry.packagePath} (paths the skill gives relative to its package start there).`,
  ];
  // Only this package's own bindings: a bound skill reads its own when it runs
  // (progressive disclosure), so the menu entry stays small however deep the graph is.
  const own = Object.entries(resolved.bindings[entry.package] ?? {});
  if (own.length) {
    lines.push('', 'Bindings (resolved by skill-solidly; the skill refers to these by name):');
    for (const [name, value] of own) lines.push(`- ${name}: ${describe(value)}`);
    const boundSkills = own.some(([, v]) => (Array.isArray(v) ? v : [v]).some((x) => x?.skill));
    if (boundSkills) lines.push(`A bound skill reads its own bindings from ${RESOLVED} (bindings → its package) when it runs.`);
  }
  const context = resolved.context?.[entry.skillDir] ?? [];
  if (context.length) {
    lines.push('', 'Context for this repo (read each file only when its condition applies):');
    for (const c of context) lines.push(`- ${c.file}: when ${c.when}`);
  }
  lines.push(END);
  return { frontmatter, block: lines.join('\n') };
}

/**
 * A Claude Code wrapper that imports the shared one (`claude: import`), so
 * the consumer block below it can hold instructions only Claude should get.
 * The plain "read" line covers a Claude Code that does not expand @ in skills.
 */
export function renderImport(entry, fromDir, sharedDir) {
  const shared = `${sharedDir}/${entry.as}/SKILL.md`;
  const rel = relative(`${fromDir}/${entry.as}`, shared);
  const frontmatter = { name: entry.as };
  const block = [
    BEGIN,
    `@${rel}`,
    '',
    `The shared wrapper for this skill is ${shared}. If its text is not shown above, read it and follow it. Anything below the end marker applies to Claude Code only.`,
    END,
  ].join('\n');
  return { frontmatter, block };
}

/** True when a wrapper's consumer block holds anything the consumer wrote. */
export const hasConsumerNotes = (text) => {
  if (!text.includes(END)) return false;
  const notes = text.slice(text.indexOf(END) + END.length).trim();
  return notes !== '' && notes !== CONSUMER_DEFAULT.trim();
};

/** Compose the full file, keeping an existing consumer block. */
export function wrapperFile(existing, { frontmatter, block }) {
  let consumer = CONSUMER_DEFAULT;
  if (existing?.includes(END)) consumer = existing.slice(existing.indexOf(END) + END.length);
  return `---\n${YAML.stringify(frontmatter).trimEnd()}\n---\n${block}${consumer}`;
}

/**
 * True when the consumer's `.claude/skills` is itself a symlink to its
 * `.agents/skills` (one folder that both agents read). Then every wrapper is
 * one file in that folder and no per-skill link is written: a link inside the
 * shared folder would point at itself. Read from the link, so it holds before
 * `.agents/skills` exists.
 */
export function sharedSkillsDir(root) {
  const claude = join(root, TARGETS.claude);
  const codex = join(root, TARGETS.codex);
  try {
    if (lstatSync(claude).isSymbolicLink() && resolve(dirname(claude), readlinkSync(claude)) === resolve(codex)) return true;
    // A link higher up (.claude -> .agents) makes them one folder too.
    return realpathSync(claude) === realpathSync(codex);
  } catch {
    return false;
  }
}

/**
 * Every wrapper sync should write: path -> { content } for a real file, or
 * { link } for a symlink. One file per skill, never a copy: when both targets
 * are on, the wrapper lives in the cross-agent folder (.agents/skills) and
 * .claude/skills/<name> is a relative symlink to its folder. A skill enabled
 * with `invocation: explicit` only exists for Claude Code (the one target that
 * can keep a skill off the model's own choices, with disable-model-invocation),
 * so it is a real file in .claude/skills and is not written for Codex.
 *
 * When .claude/skills is a link to .agents/skills (sharedSkillsDir), each
 * wrapper is one file there, written once. An explicit-invocation skill gets
 * Claude's frontmatter (disable-model-invocation) in that shared file, so
 * Codex sees it too, as a skill it may use on its own; `claude: import` needs
 * two folders and is refused.
 */
export function plannedWrappers(root, graph) {
  const plan = new Map();
  const targets = graph.consumer.targets;
  const shared = targets.includes('codex') ? 'codex' : null;
  if (shared && targets.includes('claude') && sharedSkillsDir(root)) {
    for (const entry of graph.surface) {
      if (entry.claude === 'import') {
        throw new Error(`enable ${entry.key}: claude: import needs its own .claude/skills folder, but .claude/skills is a link to .agents/skills`);
      }
      const path = `${TARGETS[shared]}/${entry.as}/SKILL.md`;
      const existing = existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null;
      // Claude's frontmatter, so an explicit skill keeps disable-model-invocation.
      plan.set(path, { content: wrapperFile(existing, renderWrapper(root, graph.resolved, entry, 'claude')) });
    }
    return plan;
  }
  // An existing file's consumer block is kept; never read one through a link.
  const existingAt = (path) => {
    const full = join(root, path);
    return existsSync(full) && !lstatSync(dirname(full)).isSymbolicLink() ? readFileSync(full, 'utf8') : null;
  };
  for (const entry of graph.surface) {
    const fileFor = (target) => {
      const path = `${TARGETS[target]}/${entry.as}/SKILL.md`;
      plan.set(path, { content: wrapperFile(existingAt(path), renderWrapper(root, graph.resolved, entry, target)) });
    };
    if (entry.invocation === 'explicit') {
      if (targets.includes('claude')) fileFor('claude');
      continue;
    }
    if (shared) fileFor(shared);
    for (const target of targets) {
      if (target === shared) continue;
      if (!shared) fileFor(target);
      else if (target === 'claude' && entry.claude === 'import') {
        const path = `${TARGETS.claude}/${entry.as}/SKILL.md`;
        const r = renderImport(entry, TARGETS.claude, TARGETS[shared]);
        // Same name and description as the shared wrapper, so the menu reads the same.
        r.frontmatter = renderWrapper(root, graph.resolved, entry, 'claude').frontmatter;
        plan.set(path, { content: wrapperFile(existingAt(path), r) });
      } else plan.set(`${TARGETS[target]}/${entry.as}`, { link: linkTarget(TARGETS[target], TARGETS[shared], entry.as) });
    }
  }
  return plan;
}

/** The relative symlink target from <from>/<name> to <to>/<name>. */
export const linkTarget = (from, to, name) => join(relative(join(from, name, '..'), to), name);
