// Custom model input validation - pure Node with minimal DOM/chrome mocks.
const path = require('node:path');
const vm = require('node:vm');
const fs = require('node:fs');
const assert = require('node:assert');

const root = path.resolve(__dirname, '..');
require(path.join(root, 'shared/config-ui.js'));
const { loadPopupRuntime } = require('./popup-runtime');

let pass = 0;
let fail = 0;
const t = (name, fn) => Promise.resolve()
  .then(fn)
  .then(() => {
    pass += 1;
    console.log(`PASS | ${name}`);
  })
  .catch((error) => {
    fail += 1;
    console.log(`FAIL | ${name} | ${error.message}`);
  });

function makeField(value = '') {
  const field = {
    value,
    style: {},
    listeners: {},
    classList: { toggle() {} },
    attributes: {},
    appendChild() {},
    matches: () => false,
    setAttribute(name, value) { this.attributes[name] = String(value); },
    getAttribute(name) { return this.attributes[name]; },
    addEventListener(event, fn) { this.listeners[event] = fn; },
    set textContent(text) { this._textContent = String(text); },
    get textContent() { return this._textContent || ''; },
  };
  return field;
}

async function makePopupPage() {
  const els = {
    provider: makeField('qwen'),
    apiKey: makeField('sk-test'),
    endpoint: makeField(''),
    endpointRow: { style: {} },
    region: makeField('cn-beijing'),
    model: makeField(''),
    modelCustom: makeField(''),
    modelCustomRow: { style: {} },
    audioType: makeField('audio/webm'),
    recordBtn: makeField('', { disabled: false }),
    tabRecordBtn: makeField('', { disabled: false }),
    saveBtn: makeField('', { disabled: false }),
    testModelBtn: makeField('', { disabled: false }),
    streamBtn: makeField('', { disabled: false }),
    result: makeField(''),
    copyBtn: makeField('', { disabled: false }),
    fillBtn: makeField('', { disabled: false }),
    optionsBtn: null,
    panelBtn: null,
    subtitleBtn: makeField('Subtitles'),
    audioInput: null,
    status: makeField(''),
  };
  Object.assign(els, {
    providerSelect: els.provider,
    apiKeyInput: els.apiKey,
    regionSelect: els.region,
    endpointInput: els.endpoint,
    modelInput: els.model,
    modelCustomInput: els.modelCustom,
    audioTypeSelect: els.audioType,
    statusDiv: els.status,
    resultText: els.result,
  });
  const listeners = { changed: [], domready: [] };
  const saved = [];
  const documentMock = {
    getElementById: (id) => Object.prototype.hasOwnProperty.call(els, id) ? els[id] : null,
    addEventListener: (event, fn) => { if (event === 'DOMContentLoaded') listeners.domready.push(fn); },
    createElement: () => ({ style: {}, click() {}, remove() {}, set href(v) {}, get href() { return ''; } }),
  };
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    document: documentMock,
    chrome: {
      storage: { onChanged: { addListener: (fn) => listeners.changed.push(fn) } },
      runtime: {
        onMessage: { addListener() {} },
        getURL: (p) => `chrome-extension://test/${p}`,
        getContexts: async () => [],
        sendMessage: async () => {},
      },
      tabs: { query: async () => [] },
      windows: { WINDOW_ID_CURRENT: -2 },
      sidePanel: {},
      offscreen: {},
    },
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    navigator: {
      clipboard: { writeText: async () => {} },
      mediaDevices: { enumerateDevices: async () => [], addEventListener() {} },
    },
    MessageClient: { send: async () => ({}) },
    MESSAGES: {},
    TARGETS: { BACKGROUND: 'background', OFFSCREEN: 'offscreen', UI: 'ui' },
    Errors: { TIMEOUT: { code: 'TIMEOUT' } },
    ConfigStore: {
      load: async () => ({
        provider: 'qwen', apiKey: 'sk-test', region: 'cn-beijing', endpoint: '',
        model: 'qwen-audio-3.1-asr-flash-streaming', audioType: 'audio/webm',
      }),
      save: async (config) => { saved.push(config); },
    },
    ConfigUI: {
      validateCustomModel: globalThis.ConfigUI.validateCustomModel,
      resolveRegionSelection: globalThis.ConfigUI.resolveRegionSelection,
      populateRegionOptions() {},
      resolveModelSelection: globalThis.ConfigUI.resolveModelSelection,
      populateModelOptions() {},
    },
    Format: {
      timestampForFile: () => 'x',
      endpointForTelemetry: (value) => String(value || '').split('?')[0].split('#')[0],
    },
    PROVIDERS: [{
      id: 'qwen',
      name: 'Qwen (DashScope)',
      defaultStreamModel: 'qwen-audio-3.1-asr-flash-streaming',
      modelSelectionFor: (model) => ({ value: '', customText: model || '' }),
      endpointFor: () => 'wss://example.test/inference',
      testConnection: async () => ({ ok: true }),
    }],
    emitDebug() {},
    RecordingStore: { isRef: () => false, read: async () => null, remove: async () => false },
    AudioRecorder: class { attach() {} start() {} stop() { return {}; } release() {} getBlob() { return null; } actualMimeType() { return ''; } static sameMimeType() { return true; } static baseMimeType(x) { return x; } },
    openMicrophone: async () => ({ stream: {} }),
    createPcmCapture() { return {}; },
  };
  sandbox.globalThis = sandbox;
  sandbox.document = documentMock;
  vm.createContext(sandbox);
  loadPopupRuntime(vm, sandbox);
  await listeners.domready[0]();
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
  return { sandbox, els, saved };
}

(async () => {
await t('validateCustomModel accepts plain model names and dated snapshots', () => {
  const validate = globalThis.ConfigUI.validateCustomModel;
  assert.strictEqual(typeof validate, 'function');
  for (const value of [
    'fun-asr-realtime',
    'qwen3-asr-flash-realtime',
    'paraformer-realtime-8k-v2',
    'fun-asr-realtime-2026-02-28',
  ]) {
    assert.deepStrictEqual(validate(value), { ok: true, value }, value);
  }
});

await t('validateCustomModel normalizes full-width punctuation from a Chinese IME', () => {
  const validate = globalThis.ConfigUI.validateCustomModel;
  // 中文输入法在中文态打出的连字符是全角 U+FF0D，肉眼与 "-" 无异。
  assert.deepStrictEqual(validate('paraformer－realtime－v2'), {
    ok: true,
    value: 'paraformer-realtime-v2',
  });
  assert.deepStrictEqual(validate('Ｑwen－Audio'), { ok: true, value: 'Qwen-Audio' });
});

await t('validateCustomModel names the offending character instead of only the charset', () => {
  const validate = globalThis.ConfigUI.validateCustomModel;
  const result = validate('model name');
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /Offending character: " " \(U\+0020\)/);
  const empty = validate('   ');
  assert.strictEqual(empty.ok, false);
  assert.strictEqual(empty.error, 'Model name is required.');
});

await t('validateCustomModel rejects control, delimiter, and oversized input', () => {
  const validate = globalThis.ConfigUI.validateCustomModel;
  for (const value of [
    'model<script>alert(1)</script>',
    'model\nheader: value',
    'model?api_key=secret',
    'model;rm -rf',
    'model/path',
    'a'.repeat(129),
  ]) {
    assert.strictEqual(validate(value).ok, false, String(value).slice(0, 40));
  }
  assert.deepStrictEqual(validate('  fun-asr-realtime  '), {
    ok: true,
    value: 'fun-asr-realtime',
  });
});

await t('custom model input has a browser-enforced pattern and maxlength', () => {
  for (const file of ['popup/popup.html', 'sidepanel/sidepanel.html', 'options/options.html']) {
    const html = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(
      html,
      /<input id="modelCustom" type="text"[^>]*pattern="\[A-Za-z0-9\._:-\]\+"[^>]*maxlength="128"/,
      `${file} is missing custom model validation attributes`,
    );
  }
});

  await t('popup persistConfig rejects unsafe custom model before saving', async () => {
    const { sandbox, els, saved } = await makePopupPage();
    els.model.value = '';
    els.modelCustom.value = 'model<script>alert(1)</script>';
    await sandbox.persistConfig();
    assert.strictEqual(saved.length, 0);
    assert.match(els.status.textContent, /Model name must use/);
  });

  await t('popup persistConfig saves a valid custom model', async () => {
    const { sandbox, els, saved } = await makePopupPage();
    els.model.value = '';
    els.modelCustom.value = 'fun-asr-realtime-2026-02-28';
    await sandbox.persistConfig();
    assert.strictEqual(saved.length, 1);
    assert.strictEqual(saved[0].model, 'fun-asr-realtime-2026-02-28');
  });
})().then(() => {
    if (fail) {
      console.log(`\n${pass} passed, ${fail} failed`);
      process.exit(1);
    }
    console.log(`\nALL PASS (${pass}/${pass + fail})`);
  });
