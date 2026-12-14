// Push commitlint selection tests for GitHub-generated squash commits.
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const { isGitHubSquash, messageForLint } = require('../scripts/lint-push');

let pass = 0;
let fail = 0;

function test(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS | ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL | ${name} | ${error.message}`);
  }
}

const squash = [
  'fix: harden diagnostics (#97)',
  '',
  '* fix: harden diagnostic telemetry boundary',
  '',
  'Restrict debug bridge injection.',
  '',
  '* docs: update diagnostics guidance',
  '',
  'Document the boundaries.',
].join('\n');

const customSquash = [
  'test: guard tracked API keys',
  '',
  '* test: guard tracked API keys',
  '',
  'Scan tracked files.',
  '',
  '* test: close real key config gaps',
  '',
  'Load all real E2E config.',
].join('\n');

test('requires GitHub merge evidence for a squash commit', () => {
  assert.equal(isGitHubSquash('GitHub', 'noreply@github.com', squash, false), false);
  assert.equal(isGitHubSquash('GitHub', 'noreply@github.com', squash, true), true);
});

test('detects a squash commit with a custom subject', () => {
  assert.equal(isGitHubSquash('GitHub', 'noreply@github.com', customSquash, true), true);
});

test('does not detect a normal commit from GitHub', () => {
  assert.equal(isGitHubSquash('GitHub', 'user@example.com', squash, true), false);
});

test('does not detect a squash-shaped message from a local author', () => {
  assert.equal(isGitHubSquash('Local User', 'noreply@github.com', squash, true), false);
});

test('rejects a non-Conventional subject even with merge evidence', () => {
  assert.equal(isGitHubSquash('GitHub', 'noreply@github.com', 'Merge pull request #97\n\nBody', true), false);
});

test('detects a squash commit with custom body formatting', () => {
  assert.equal(isGitHubSquash('GitHub', 'noreply@github.com', 'test: guard tracked API keys\n\nCustom body.', true), true);
});

test('detects a squash commit with two custom body paragraphs', () => {
  const customMessage = [
    'test: guard tracked API keys',
    '',
    'Scan all tracked files for committed API keys.',
    '',
    'Also load speech and expectation settings externally.',
  ].join('\n');
  assert.equal(isGitHubSquash('GitHub', 'noreply@github.com', customMessage, true), true);
  assert.equal(messageForLint(customMessage, true), 'test: guard tracked API keys\n');
});

test('exempts only the generated body, not the subject', () => {
  assert.equal(messageForLint(squash, true), 'fix: harden diagnostics (#97)\n');
  assert.equal(messageForLint(customSquash, true), 'test: guard tracked API keys\n');
  assert.equal(messageForLint(squash, false), `${squash}\n`);
});

test('a GitHub identity without merge evidence keeps body linting enabled', () => {
  const message = 'fix: ordinary push\n\n' + 'x'.repeat(100);
  assert.equal(isGitHubSquash('GitHub', 'noreply@github.com', message, false), false);
  assert.equal(messageForLint(message, false), `${message}\n`);
});

test('lints the rewritten commit when a force-push before SHA is unreachable', () => {
  const current = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const missingBefore = '0'.repeat(39) + '1';
  const result = spawnSync(process.execPath, ['scripts/lint-push.js', missingBefore, current], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exitCode = 1;
