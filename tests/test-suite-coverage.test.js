'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const suiteFiles = fs.readdirSync(__dirname)
  .filter((file) => /^[a-z0-9-]+\.test\.js$/.test(file))
  .sort();
const packageSource = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
const scriptsSource = packageSource.match(/^  "scripts": \{([\s\S]*?)^  \},/m);
assert.ok(scriptsSource, 'package.json must contain a scripts object');
const scriptKeys = scriptsSource[1].match(/^    "([^"]+)":/gm)
  .map((line) => line.trim().slice(1, -2));
assert.ok(scriptKeys.includes('test'), 'script-key extraction must find npm test');
assert.equal(
  new Set(scriptKeys).size,
  scriptKeys.length,
  'package.json scripts must not contain duplicate keys; npm silently uses the last one',
);
assert.notEqual(
  new Set([...scriptKeys, 'test']).size,
  [...scriptKeys, 'test'].length,
  'a duplicate test key must fail even when JSON.parse accepts it',
);
const packageJson = JSON.parse(packageSource);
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
