// Vendored workflows. A package can ship a CI workflow (GitHub Actions) that a
// consumer copies into its own .github/workflows/: sync renders the package's
// template with the consumer's resolved paths and bindings and writes it
// there. The copy then runs from the consumer's own repo, so it needs no
// cross-repo `uses:` (and no Actions allow-list entry), and every bump shows
// the workflow's real diff in the consumer's pull request.
//
// A template is the workflow itself, with placeholders sync fills in:
//   {{skill-solidly path <package>}}             where the package is installed
//   {{skill-solidly binding <package> <param>}}  a param's value (a skill or file binding: its path)
//   {{skill-solidly binding? <package> <param>}} the same, or nothing when the package or param is absent
//   {{skill-solidly checkouts}}                  every repo checkout's path, space-separated
// Every value is a plain path or word (letters, digits, ".", "_", "/", "-"),
// so nothing a manifest says can become YAML or an Actions expression.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKFLOW_HEADER = '# skill-solidly:generated';
const PLACEHOLDER = /\{\{skill-solidly ([^{}]*)\}\}/g;
const SAFE = /^[A-Za-z0-9._/-]*$/;

/** The text of one binding value, or undefined when it has none. */
function bindingText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && !Array.isArray(value)) return value.skill ?? value.file;
  if (Array.isArray(value)) return undefined;
  return String(value);
}

/** Fill a template's placeholders from a resolved graph. Throws on an unknown or unsafe one. */
export function renderTemplate(text, resolved, where) {
  return text.replace(PLACEHOLDER, (whole, expr) => {
    const [op, pkg, param, ...rest] = expr.trim().split(/\s+/);
    const fail = (why) => {
      throw new Error(`${where}: ${whole} ${why}`);
    };
    let value;
    if (op === 'checkouts' && !pkg) {
      value = Object.values(resolved.checkouts ?? {}).map((c) => c.path).sort();
      for (const v of value) if (!SAFE.test(v)) fail(`has a path with characters it can't have: ${JSON.stringify(v)}`);
      return value.join(' ');
    }
    if (rest.length) fail('has too many words');
    if (op === 'path' && pkg && !param) {
      value = resolved.packages?.[pkg]?.path;
      if (value === undefined) fail(`names no package (packages: ${Object.keys(resolved.packages ?? {}).join(', ')})`);
    } else if ((op === 'binding' || op === 'binding?') && pkg && param) {
      const b = resolved.bindings?.[pkg];
      if (!b || !Object.hasOwn(b, param)) {
        if (op === 'binding?') return '';
        fail(b ? `names a param ${pkg} doesn't have` : 'names no package');
      }
      value = bindingText(b[param]);
      if (value === undefined) fail('is a list; a workflow can only take one value');
    } else fail('is not a placeholder skill-solidly knows (path, binding, binding?, checkouts)');
    if (!SAFE.test(value)) fail(`would put ${JSON.stringify(value)} into the workflow, which has characters it can't have`);
    return value;
  });
}

/** Where a template came from, for the header: repo@commit:file, or the local path. */
function sourceOf(resolved, w) {
  const p = resolved.packages?.[w.package];
  if (!p || p.local) return w.template;
  return `${p.repo}@${p.sha.slice(0, 12)}:${w.template.slice(p.path.length + 1) || w.template}`;
}

/** Every vendored workflow sync should write: path -> content. */
export function plannedWorkflows(root, resolved) {
  const plan = new Map();
  for (const [path, w] of Object.entries(resolved.workflows ?? {})) {
    const full = join(root, w.template);
    if (!existsSync(full)) throw new Error(`workflows ${w.package}:${w.workflow}: its template ${w.template} does not exist`);
    const body = renderTemplate(readFileSync(full, 'utf8'), resolved, `${w.package}'s workflow ${w.workflow}`);
    const header = [
      // Two lines: workflowBody below drops exactly these.
      `${WORKFLOW_HEADER} from ${w.package}'s workflow "${w.workflow}" (${sourceOf(resolved, w)}).`,
      '# Don\'t edit this file: change skill-solidly.yml (or the package) and run "skill-solidly sync".',
      '',
    ].join('\n');
    plan.set(path, header + body);
  }
  return plan;
}

/** True when a file at <path> is one sync wrote (safe to replace or remove). */
export const isGeneratedWorkflow = (root, path) =>
  existsSync(join(root, path)) && readFileSync(join(root, path), 'utf8').startsWith(WORKFLOW_HEADER);

/** A rendered workflow without the generated header sync puts on top (which names the commit, so moves on every bump). */
export function workflowBody(text) {
  return text.startsWith(WORKFLOW_HEADER) ? text.split('\n').slice(2).join('\n') : text;
}
