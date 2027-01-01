'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const guide = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');

/**
 * 去掉注释，只留代码。
 *
 * 注释里提到某个名字不算违规 —— 例如 popup/app-config.js 会解释"空模型落到
 * provider 的默认模型"，那是说明，不是第二份规则。
 *
 * @param {string} source
 * @returns {string}
 */
function codeOnly(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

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
    const source = codeOnly(fs.readFileSync(file, 'utf8'));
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

// ---- 单一模型决策点（issue #252） -------------------------------------
//
// "会话真正跑哪个模型"只有一处说了算：provider.resolveStreamModel()。
// 运行时任何别处都不得自己再推导一遍回落规则 —— 决策点之外多一份规则，就
// 会重演 #238：弹窗说 A、Test Model 报 B、会话其实跑 C。
//
// 请求的模型名必须原样到达 resolver。谁先替用户改写了它，谁就把回落藏起来：
// 流式侧再也判不出"保存的模型被换掉了"，用户也就再也听不到这句提醒。

assert.ok(
  fs.readFileSync(path.join(root, 'transcription/providers/base.js'), 'utf8')
    .includes('static resolveStreamModel('),
  'BaseProvider must own the single resolveStreamModel resolver',
);

// 运行时目录，但不含 transcription/ —— 规则住在 provider 层，那里读
// defaultStreamModel 是定义规则，不是复制规则。
const modelRuleSurfaces = [
  'audio',
  'background',
  'content',
  'messaging',
  'offscreen',
  'options',
  'popup',
  'shared',
  'sidepanel',
  'store',
];

for (const surface of modelRuleSurfaces) {
  const fullPath = path.join(root, surface);
  const files = fs.statSync(fullPath).isDirectory()
    ? fs.readdirSync(fullPath, { recursive: true })
      .filter((file) => file.endsWith('.js'))
      .map((file) => path.join(fullPath, file))
    : [fullPath];
  for (const file of files) {
    assert.doesNotMatch(
      codeOnly(fs.readFileSync(file, 'utf8')),
      /\.defaultStreamModel\b/,
      `${path.relative(root, file)} must not re-derive the default model; ask provider.resolveStreamModel()`,
    );
  }
}

const offscreenSource = fs.readFileSync(path.join(root, 'offscreen/offscreen-streaming.js'), 'utf8');
assert.ok(
  offscreenSource.includes('provider.resolveStreamModel('),
  'the streaming host must resolve the running model through the resolver',
);

const popupStreaming = codeOnly(fs.readFileSync(path.join(root, 'popup/app-streaming.js'), 'utf8'));
assert.ok(
  !popupStreaming.includes('resolveStreamModel'),
  'the popup must send the requested model name unchanged; resolving it there would hide the fallback from the streaming host',
);

assert.ok(
  fs.readFileSync(path.join(root, 'shared/config-ui.js'), 'utf8').includes('provider.resolveStreamModel('),
  'the UI doors must be built on the resolver',
);

const requiredDoors = {
  'popup/app-config.js': ['globalThis.ConfigUI.supersededModelNotice('],
  'popup/app-ui.js': ['globalThis.ConfigUI.testModelWithFallback('],
  'options/options.js': [
    'globalThis.ConfigUI.supersededModelNotice(',
    'globalThis.ConfigUI.resolveModelForSave(',
    'globalThis.ConfigUI.testModelWithFallback(',
  ],
};
for (const [file, doors] of Object.entries(requiredDoors)) {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  for (const door of doors) {
    assert.ok(source.includes(door), `${file} must reach the resolver through ${door}`);
  }
}

assert.ok(
  guide.includes('resolveStreamModel'),
  'AGENTS.md must record the single model resolver contract',
);

console.log('PASS | shared script, shortcut, provider entry-point, and model resolver rules are enforced');
