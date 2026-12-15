'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert');

const root = path.resolve(__dirname, '..');
const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const testScript = packageJson.scripts.test;

assert.match(testScript, /tests\/background-events\.test\.js/);
assert.ok(fs.existsSync(path.join(root, 'tests/background-events.test.js')));
assert.ok(fs.existsSync(path.join(root, 'tests/background-runtime.js')));
assert.match(testScript, /tests\/background-routing\.test\.js/);
assert.ok(fs.existsSync(path.join(root, 'tests/background-routing.test.js')));

console.log('PASS | background event coverage runs in the default test suite');
