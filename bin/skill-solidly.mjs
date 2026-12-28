#!/usr/bin/env node
import { bump } from '../src/bump.mjs';
import { bindings, check, init, packagePath, sync, syncFrozen } from '../src/commands.mjs';

const usage = `skill-solidly <command>

  init              write a starter skill-solidly.yml
  sync [--prune]    resolve, fetch packages as sibling submodules, write wrappers and vendored workflows
  sync --frozen     fetch exactly the recorded gitlinks (CI, session hooks)
  bump <alias> [ref]   move one dependency to a newer commit (or [ref]), sync, and show what changed
  check             fail if gitlinks, manifests, resolved.json, wrappers or vendored workflows disagree
  bindings <pkg> [param]   print a package's bindings (or one) as JSON
  path <pkg>        print where a package is installed`;

const [command, ...flags] = process.argv.slice(2);
const root = process.cwd();
try {
  if (command === 'init') console.log(init(root));
  else if (command === 'sync' && flags.includes('--frozen')) syncFrozen(root);
  else if (command === 'bump' && flags[0] && flags.length <= 2) bump(root, flags[0], flags[1]);
  else if (command === 'sync') sync(root, { prune: flags.includes('--prune') });
  else if (command === 'bindings' && flags[0]) {
    const value = bindings(root, flags[0], flags[1]);
    // A skill or file binding prints as its path, so shell steps can use it directly.
    if (value && typeof value === 'object' && !Array.isArray(value) && (value.skill || value.file)) console.log(value.skill ?? value.file);
    else console.log(typeof value === 'string' ? value : JSON.stringify(value));
  } else if (command === 'path' && flags[0]) console.log(packagePath(root, flags[0]));
  else if (command === 'check') {
    const problems = check(root);
    if (problems.length) {
      console.error(problems.map((p) => `✗ ${p}`).join('\n'));
      process.exit(1);
    }
    console.log('✓ skill-solidly check passed');
  } else {
    console.log(usage);
    process.exit(command ? 1 : 0);
  }
} catch (err) {
  console.error(`skill-solidly: ${err.message}`);
  process.exit(1);
}
