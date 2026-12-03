// Structural guard for the dedicated real-network runner: temporary Chrome
// profiles must be cleaned up, and startup failures must still verify lifecycle.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert');

const root = path.resolve(__dirname, '..');
const runner = fs.readFileSync(
  path.join(root, 'tests', 'e2e', 'real-network.js'),
  'utf8',
);
const suite = fs.readFileSync(
  path.join(root, 'tests', 'e2e', 'run.js'),
  'utf8',
);

assert.match(
  runner,
  /finally \{[\s\S]*await H\.removeTempDir\(userDataDir\)/,
  'real-network.js must remove its temporary Chrome profile in finally',
);

console.log('PASS | real-network E2E removes its temporary Chrome profile');

const realNetworkSuite = suite.slice(
  suite.indexOf('async function runRealNetworkSuite'),
  suite.indexOf('async function runLongRunSuite'),
);
assert.match(
  realNetworkSuite,
  /if \(!realStarted\) \{[\s\S]*await waitForOffscreenClosed\(browser\);[\s\S]*offscreenClosed\(browser\)[\s\S]*popup\.__e2eErrors[\s\S]*return;/,
  'real-network startup failure must still verify offscreen cleanup and page errors',
);

console.log('PASS | real-network startup failure reports lifecycle and page errors');
