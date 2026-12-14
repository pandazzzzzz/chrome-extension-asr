// Lint commits added by a push.
//
// GitHub squash merges combine every PR commit body into one generated body.
// The aggregate can exceed the 280-character limit even when every source
// commit passed commitlint. For GitHub-generated squash commits, validate the
// subject against the full rules but omit the generated body.
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = require('node:path').resolve(__dirname, '..');
const COMMITLINT_CLI = require.resolve('@commitlint/cli/cli.js');

function normalizeMessage(message) {
  return `${String(message).replace(/\r\n/g, '\n').trimEnd()}\n`;
}

function isGitHubSquash(committerName, committerEmail, message, githubEvidence) {
  if (!githubEvidence) return false;
  if (committerName !== 'GitHub' || committerEmail !== 'noreply@github.com') return false;
  const lines = normalizeMessage(message).trimEnd().split('\n');
  return /^[a-z]+: \S.*$/.test(lines[0] || '');
}

function messageForLint(message, generatedSquash) {
  const normalized = normalizeMessage(message);
  if (!generatedSquash) return normalized;
  return `${normalized.split('\n')[0]}\n`;
}

function hasGitHubMergeEvidence(sha) {
  if (!process.env.GITHUB_TOKEN || !process.env.GITHUB_REPOSITORY) return false;
  const query = `.[] | select(.merged_at != null and .merge_commit_sha == "${sha}") | .number`;
  const result = spawnSync('gh', [
    'api', `repos/${process.env.GITHUB_REPOSITORY}/commits/${sha}/pulls`, '--jq', query,
  ], { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() !== '';
}

function git(args) {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
}

function lintMessage(message) {
  return spawnSync(process.execPath, [COMMITLINT_CLI, '--verbose'], {
    cwd: ROOT,
    encoding: 'utf8',
    input: message,
  });
}

function main() {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) {
    console.error('usage: node scripts/lint-push.js <from-sha> <to-sha>');
    process.exitCode = 2;
    return;
  }

  const beforeExists = spawnSync('git', ['cat-file', '-e', `${from}^{commit}`], {
    cwd: ROOT,
    stdio: 'ignore',
  }).status === 0;
  if (!beforeExists) {
    console.log(`Before SHA ${from} is unavailable (force-push); linting only ${to}.`);
  }
  const rangeArgs = beforeExists
    ? ['rev-list', '--reverse', `${from}..${to}`]
    : ['rev-list', '--reverse', '--max-count=1', to];
  const commits = git(rangeArgs).split(/\r?\n/).filter(Boolean);
  if (commits.length === 0) {
    console.log('No commits to lint.');
    return;
  }

  let failed = 0;
  for (const sha of commits) {
    const committer = git(['show', '-s', '--format=%cn', sha]).trim();
    const committerEmail = git(['show', '-s', '--format=%ce', sha]).trim();
    const message = git(['show', '-s', '--format=%B', sha]);
    const generatedSquash = isGitHubSquash(committer, committerEmail, message, hasGitHubMergeEvidence(sha));
    const result = lintMessage(messageForLint(message, generatedSquash));

    if (generatedSquash) {
      console.log(`GitHub squash body limits exempt for ${sha.slice(0, 7)}.`);
    }
    if (result.error) console.error(result.error.message);
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.stderr) process.stderr.write(result.stderr);
    if (result.status !== 0) failed += 1;
  }

  if (failed > 0) process.exitCode = 1;
}

if (require.main === module) main();

module.exports = { isGitHubSquash, messageForLint, normalizeMessage };
