// Generated wrappers: the only files that put a skill on an agent's menu. The
// consumer decides that surface (which skills, their names, descriptions and
// invocation); everything else stays a building block the agent never sees.
// Each wrapper has a generated block (rewritten by sync) and a consumer block
// below it that the composer never touches.
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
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

/** Compose the full file, keeping an existing consumer block. */
export function wrapperFile(existing, { frontmatter, block }) {
  let consumer = CONSUMER_DEFAULT;
  if (existing?.includes(END)) consumer = existing.slice(existing.indexOf(END) + END.length);
  return `---\n${YAML.stringify(frontmatter).trimEnd()}\n---\n${block}${consumer}`;
}

/**
 * Every wrapper sync should write: path -> { content } for a real file, or
 * { link } for a symlink. One file per skill, never a copy: when both targets
 * are on, the wrapper lives in the cross-agent folder (.agents/skills) and
 * .claude/skills/<name> is a relative symlink to its folder. A skill enabled
 * with `invocation: explicit` only exists for Claude Code (the one target that
 * can keep a skill off the model's own choices, with disable-model-invocation),
 * so it is a real file in .claude/skills and is not written for Codex.
 */
export function plannedWrappers(root, graph) {
  const plan = new Map();
  const targets = graph.consumer.targets;
  const shared = targets.includes('codex') ? 'codex' : null;
  for (const entry of graph.surface) {
    const fileFor = (target) => {
      const path = `${TARGETS[target]}/${entry.as}/SKILL.md`;
      const full = join(root, path);
      const existing = existsSync(full) && !lstatSync(dirname(full)).isSymbolicLink() ? readFileSync(full, 'utf8') : null;
      plan.set(path, { content: wrapperFile(existing, renderWrapper(root, graph.resolved, entry, target)) });
    };
    if (entry.invocation === 'explicit') {
      if (targets.includes('claude')) fileFor('claude');
      continue;
    }
    if (shared) fileFor(shared);
    for (const target of targets) {
      if (target === shared) continue;
      if (!shared) fileFor(target);
      else plan.set(`${TARGETS[target]}/${entry.as}`, { link: linkTarget(TARGETS[target], TARGETS[shared], entry.as) });
    }
  }
  return plan;
}

/** The relative symlink target from <from>/<name> to <to>/<name>. */
export const linkTarget = (from, to, name) => join(relative(join(from, name, '..'), to), name);
