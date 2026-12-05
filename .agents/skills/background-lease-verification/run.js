'use strict';

const { spawnSync } = require('node:child_process');
const path = require('node:path');

const root = path.resolve(__dirname, '../../..');
const suites = [
  'tests/background-lifecycle.test.js',
  'tests/background-arbitration.test.js',
];

let failed = false;
for (const suite of suites) {
  console.log(`RUN ${suite}`);
  const result = spawnSync(process.execPath, [path.join(root, suite)], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(result.error.message);
    failed = true;
  } else if (result.status !== 0) {
    failed = true;
  }
}

if (failed) process.exitCode = 1;
