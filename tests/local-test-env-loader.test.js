'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'scripts/load-local-test-env.js'), 'utf8');

function runWithEnv(env, files) {
  const recorded = [];
  const fakeRequire = (id) => {
    if (id === 'node:fs') {
      return {
        readFileSync(file) {
          const key = path.basename(file);
          if (!(key in files)) {
            const error = new Error('missing');
            error.code = 'ENOENT';
            throw error;
          }
          return files[key];
        },
      };
    }
    if (id === 'node:os') return { homedir: () => 'C:/Users/test' };
    if (id === 'node:path') return path;
    if (id === 'node:child_process') {
      return {
        spawnSync(binary, args, options) {
          recorded.push({ binary, args, env: { ...options.env } });
          return { status: 0 };
        },
      };
    }
    throw new Error(`unexpected require: ${id}`);
  };
  const sandbox = {
    require: fakeRequire,
    process: {
      argv: ['node', 'loader', 'test:e2e:real:runner'],
      env: { npm_execpath: 'C:/npm/bin/npm-cli.js', ...env },
      exit() {},
    },
    console: { error() {}, log() {} },
    __dirname: path.join(root, 'scripts'),
    Buffer,
  };
  vm.runInNewContext(source, sandbox);
  return recorded;
}

const configName = '.chrome-asr-test.env';
const body = [
  '# comment',
  'ASR_TEST_API_KEY=file-key',
  'ASR_TEST_MODEL=file-model',
  'ASR_TEST_SPEECH=C:/test-audio/reference.wav',
  'ASR_TEST_EXPECT=verified reference transcript',
  'UNRELATED=ignored',
].join('\n');

const fromFile = runWithEnv({}, { [configName]: body })[0];
assert.equal(fromFile.env.ASR_TEST_API_KEY, 'file-key');
assert.equal(fromFile.env.ASR_TEST_MODEL, 'file-model');
assert.equal(fromFile.env.ASR_TEST_SPEECH, 'C:/test-audio/reference.wav');
assert.equal(fromFile.env.ASR_TEST_EXPECT, 'verified reference transcript');
assert.equal(fromFile.env.UNRELATED, undefined);
assert.equal(fromFile.args[0], 'C:/npm/bin/npm-cli.js');
assert.equal(fromFile.args[1], 'run');
assert.equal(fromFile.args[2], 'test:e2e:real:runner');

const overridden = runWithEnv(
  { ASR_TEST_API_KEY: 'shell-key' },
  { [configName]: body },
)[0];
assert.equal(overridden.env.ASR_TEST_API_KEY, 'shell-key');

const missing = runWithEnv(
  { ASR_TEST_API_KEY: 'shell-key' },
  {},
)[0];
assert.equal(missing.env.ASR_TEST_API_KEY, 'shell-key');

assert.doesNotMatch(source, /console\.log\([^)]*ASR_TEST_API_KEY/);
assert.match(source, /\.chrome-asr-test\.env/);
assert.match(source, /os\.homedir\(\)/);

console.log('PASS | local test env loader injects external config without printing secrets');
