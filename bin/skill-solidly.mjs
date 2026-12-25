#!/usr/bin/env node
import { check, init, sync, syncFrozen } from '../src/commands.mjs';

const usage = `skill-solidly <command>

  init              write a starter skill-solidly.yml
  sync [--prune]    resolve, fetch packages as sibling submodules, write wrappers
  sync --frozen     fetch exactly the recorded gitlinks (CI, session hooks)
  check             fail if gitlinks, manifests, resolved.json or wrappers disagree`;

const [command, ...flags] = process.argv.slice(2);
const root = process.cwd();
try {
  if (command === 'init') console.log(init(root));
  else if (command === 'sync' && flags.includes('--frozen')) syncFrozen(root);
  else if (command === 'sync') sync(root, { prune: flags.includes('--prune') });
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
