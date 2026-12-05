'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const suiteFiles = fs.readdirSync(__dirname)
  .filter((file) => /^[a-z0-9-]+\.test\.js$/.test(file))
  .sort();
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const commands = packageJson.scripts.test.split(' && ');
const invoked = new Set();

for (const command of commands) {
  const match = command.match(/^node tests\/([a-z0-9-]+\.test\.js)$/);
  assert.ok(match, `npm test command is not a Node suite invocation: ${command}`);
  assert.ok(!invoked.has(match[1]), `npm test runs ${match[1]} more than once`);
  invoked.add(match[1]);
}

assert.deepEqual(
  [...invoked].sort(),
  suiteFiles,
  'Every tests/*.test.js file must run exactly once in npm test. Add the missing suite to package.json.',
);

console.log(`PASS | npm test covers all ${suiteFiles.length} top-level Node suites`);
