'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const guide = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
const skillPath = '.agents/skills/background-lease-verification/SKILL.md';
const ignored = require('node:child_process').spawnSync(
  'git',
  ['check-ignore', '--quiet', '--', skillPath],
  { cwd: root },
);
assert.equal(
  ignored.status,
  1,
  `${skillPath} is project source; keep the .gitignore exception so it cannot disappear locally`,
);
assert.ok(fs.existsSync(path.join(root, skillPath)), `${skillPath} must exist`);
const envLocalIgnored = require('node:child_process').spawnSync(
  'git',
  ['check-ignore', '--quiet', '--', '.env.local'],
  { cwd: root },
);
const envLocalTracked = require('node:child_process').spawnSync(
  'git',
  ['ls-files', '--error-unmatch', '--', '.env.local'],
  { cwd: root },
).status === 0;
assert.equal(
  envLocalTracked,
  false,
  '.env.local holds the real API key and must never be tracked',
);
assert.equal(
  envLocalIgnored.status,
  0,
  '.env.local must stay ignored; removing the rule would expose the real API key',
);

const trackedFiles = require('node:child_process').execFileSync(
  'git',
  ['ls-files', '-z'],
  { cwd: root, encoding: 'utf8' },
).split('\0').filter(Boolean);
const allowedFakeKey = 'sk-secret.proxy.example';
const keyPattern = new RegExp('sk-[A-Za-z0-9._-]{20,}');
for (const file of trackedFiles) {
  const source = fs.readFileSync(path.join(root, file), 'utf8')
    .split(allowedFakeKey).join('');
  assert.doesNotMatch(
    source,
    keyPattern,
    `${file} must not contain an API key other than the exact approved fake value`,
  );
}
assert.doesNotMatch(
  'sk-secret.proxy.example suffix'.split(allowedFakeKey).join(''),
  keyPattern,
  'the exact fake value remains accepted',
);
assert.match(
  ['sk-new', 'fixture-value-that-is-not-approved'].join('-').split(allowedFakeKey).join(''),
  keyPattern,
  'a second key in a previously exempt file is still rejected',
);
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
const sharedSurfaces = [
  'background/background.js',
  'offscreen/offscreen.js',
  'offscreen/offscreen-streaming.js',
  'audio',
  'store',
  'transcription',
  'messaging',
];

for (const surface of sharedSurfaces) {
  const fullPath = path.join(root, surface);
  const files = fs.statSync(fullPath).isDirectory()
    ? fs.readdirSync(fullPath, { recursive: true })
      .filter((file) => file.endsWith('.js'))
      .map((file) => path.join(fullPath, file))
    : [fullPath];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1');
    assert.doesNotMatch(
      source,
      /\bwindow\./,
      `${path.relative(root, file)} must use globalThis for shared cross-context scripts`,
    );
  }
}

assert.equal(manifest.commands._execute_action.suggested_key.default, 'Ctrl+Shift+Y');
assert.equal(manifest.commands['open-side-panel'].suggested_key.default, 'Ctrl+Shift+U');
assert.equal(
  manifest.commands['open-options'].suggested_key,
  undefined,
  'open-options must have no default key because Chrome drops a reserved shortcut silently',
);
assert.equal(guide.includes('Ctrl+Shift+Y'), manifest.commands._execute_action.suggested_key.default === 'Ctrl+Shift+Y');
assert.equal(guide.includes('Ctrl+Shift+U'), manifest.commands['open-side-panel'].suggested_key.default === 'Ctrl+Shift+U');

for (const surface of ['popup/popup.html', 'sidepanel/sidepanel.html', 'options/options.html', 'offscreen/offscreen.html']) {
  const html = fs.readFileSync(path.join(root, surface), 'utf8');
  for (const provider of ['base.js', 'qwen.js', 'index.js']) {
    const scripts = [...html.matchAll(/<script\b[^>]*\bsrc="([^"]+)"[^>]*>\s*<\/script\s*>/gi)]
      .map((match) => match[1].replace(/^\.\.\//, ''));
    assert.ok(
      scripts.includes(`transcription/providers/${provider}`),
      `${surface} must load ${provider}; offscreen is the real streaming host`,
    );
  }
}

console.log('PASS | shared script, shortcut, and provider entry-point rules are enforced');
