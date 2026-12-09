'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const CONFIG_PATH = path.join(os.homedir(), '.chrome-asr-test.env');
const KEYS = [
  'ASR_TEST_API_KEY',
  'ASR_TEST_ENDPOINT',
  'ASR_TEST_MODEL',
  'ASR_TEST_SPEECH',
  'ASR_TEST_EXPECT',
];

function loadLocalEnv() {
  let contents;
  try {
    contents = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }

  const values = {};
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
    if (match && KEYS.includes(match[1])) values[match[1]] = match[2];
  }
  return values;
}

function main() {
  const command = process.argv[2];
  if (!command) {
    console.error('Usage: node scripts/load-local-test-env.js <npm-script>');
    process.exit(2);
  }

  const env = { ...process.env };
  for (const [key, value] of Object.entries(loadLocalEnv())) {
    if (!env[key]) env[key] = value;
  }

  const npmCli = process.env.npm_execpath;
  if (!npmCli) {
    console.error('Run this helper through npm scripts so npm_execpath is available.');
    process.exit(2);
  }
  const result = spawnSync(process.execPath, [npmCli, 'run', command], {
    cwd: path.resolve(__dirname, '..'),
    env,
    stdio: 'inherit',
  });
  process.exit(result.status === null ? 1 : result.status);
}

main();
