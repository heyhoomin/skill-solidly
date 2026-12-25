// Generated wrappers: the only files that put a package's skill on an agent's
// menu. Each has a generated block (rewritten by sync) and a consumer block
// below it that the composer never touches.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { skillFrontmatter, TARGETS } from './manifest.mjs';

export const BEGIN = '<!-- skill-solidly:generated begin -->';
export const END = '<!-- skill-solidly:generated end -->';
const CONSUMER_DEFAULT = '\n<!-- Notes for this repo go below this line; skill-solidly never changes them. -->\n';

/** Bindings visible to an export: its package's, plus those of every package its skill params reach. */
function reachableBindings(resolved, pkgName) {
  const out = [];
  const seen = new Set();
  const visit = (name, prefix) => {
    if (seen.has(name)) return;
    seen.add(name);
    const b = resolved.bindings[name] ?? {};
    for (const [param, value] of Object.entries(b)) {
      out.push([`${prefix}${param}`, value]);
      for (const item of Array.isArray(value) ? value : [value]) {
        const path = item?.skill ?? item?.file;
        if (!path) continue;
        const owner = Object.entries(resolved.packages).find(([, p]) => path === p.path || path.startsWith(`${p.path}/`));
        if (owner) visit(owner[0], `${prefix}${param} > `);
      }
    }
  };
  visit(pkgName, '');
  return out;
}

function describe(value) {
  if (Array.isArray(value)) return value.map(describe).join(', ');
  if (value === null) return '(none: the skill uses its own default behaviour)';
  if (value && typeof value === 'object') return value.skill ?? value.file ?? JSON.stringify(value);
  return String(value);
}

/** The generated block and frontmatter for one enabled export. */
export function renderWrapper(root, resolved, pkgName, exportName, skillDir) {
  const fm = skillFrontmatter(join(root, skillDir, 'SKILL.md')) ?? {};
  const frontmatter = { name: exportName, description: fm.description ?? `${pkgName}: ${exportName}` };
  const lines = [
    BEGIN,
    `Read ${skillDir}/SKILL.md and follow it. This wrapper only binds its parameters.`,
  ];
  const bindings = reachableBindings(resolved, pkgName);
  if (bindings.length) {
    lines.push('', 'Bindings (resolved by skill-solidly; the skill refers to these by name):');
    for (const [name, value] of bindings) lines.push(`- ${name}: ${describe(value)}`);
  }
  const context = resolved.context?.[skillDir] ?? [];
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

/** Every wrapper file sync should write: path -> content. */
export function plannedWrappers(root, graph) {
  const { consumer, selected, byName, aliasByRepo, resolved } = graph;
  const files = new Map();
  for (const entry of consumer.enable) {
    const [alias, exportName] = String(entry).split(':');
    const repo = Object.keys(aliasByRepo).find((r) => aliasByRepo[r] === alias);
    const pkg = repo ? selected.get(repo) : byName.get(alias);
    const skillDir = `${pkg.dir}/${pkg.manifest.exports[exportName]}`;
    const rendered = renderWrapper(root, resolved, pkg.manifest.name, exportName, skillDir);
    for (const target of consumer.targets) {
      const path = `${TARGETS[target]}/${exportName}/SKILL.md`;
      const full = join(root, path);
      const existing = existsSync(full) ? readFileSync(full, 'utf8') : null;
      files.set(path, wrapperFile(existing, rendered));
    }
  }
  return files;
}
