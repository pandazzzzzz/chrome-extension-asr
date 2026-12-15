'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { createBackgroundRuntime } = require('./background-runtime');

const root = path.resolve(__dirname, '..');

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS | ${name}`);
  } catch (error) {
    console.error(`FAIL | ${name} | ${error.message}`);
    process.exitCode = 1;
  }
}

function dispatch(page, message, sender = {}) {
  return new Promise((resolve) => {
    let handled = false;
    for (const listener of page.messageListeners) {
      const retained = listener(message, sender, (response) => {
        if (!handled) {
          handled = true;
          resolve(response);
        }
      });
      if (retained === false) resolve(undefined);
    }
    if (!handled && message.target !== undefined && message.target !== 'background') {
      resolve(undefined);
    }
  });
}

function dispatchWithReply(page, message, sender = {}) {
  let response;
  let replied = false;
  for (const listener of page.messageListeners.slice(0, 1)) {
    listener(message, sender, (value) => {
      if (!replied) {
        replied = true;
        response = value;
      }
    });
  }
  return { response, replied };
}

(async () => {
  await test('fill rejects empty text before touching tabs', async () => {
    const page = createBackgroundRuntime();
    const response = await dispatch(page, { type: 'asr:fill-text', payload: {}, target: 'background' });
    assert.strictEqual(response?.ok, false);
    assert.strictEqual(response?.error?.code, 'NO_TEXT');
  });

  await test('fill returns NO_TAB when no active tab exists', async () => {
    const page = createBackgroundRuntime();
    page.sandbox.chrome.tabs.query = async () => [];
    const response = await dispatch(page, { type: 'asr:fill-text', payload: { text: 'hello' }, target: 'background' });
    assert.strictEqual(response?.error?.code, 'NO_TAB');
  });

  await test('history reports storage failures and refuses empty text', async () => {
    const page = createBackgroundRuntime();
    const added = [];
    page.sandbox.HistoryStore = {
      async add(record) {
        added.push(record);
        if (record.text === 'boom') throw new Error('database offline');
      },
    };
    assert.strictEqual(
      (await dispatch(page, { type: 'asr:history-add', payload: {}, target: 'background' })).error.code,
      'NO_TEXT',
    );
    const failed = await dispatch(page, { type: 'asr:history-add', payload: { text: 'boom' }, target: 'background' });
    assert.strictEqual(failed.error.code, 'STORAGE_ERROR');
    const saved = await dispatch(page, {
      type: 'asr:history-add',
      payload: { text: 'hello', provider: 'qwen', model: 'm' },
      target: 'background',
    });
    assert.strictEqual(saved?.ok, true);
    assert.strictEqual(saved?.data?.saved, true);
    assert.strictEqual(added[1].text, 'hello');
    assert.strictEqual(added[1].provider, 'qwen');
    assert.strictEqual(added[1].model, 'm');
  });

  await test('unknown actions and non-background targets stay isolated', async () => {
    const page = createBackgroundRuntime();
    const unknown = await dispatch(page, { type: 'asr:not-real', target: 'background' });
    assert.strictEqual(unknown.error.code, 'UNKNOWN_ACTION');
    assert.strictEqual(
      await dispatch(page, { type: 'asr:fill-text', payload: { text: 'x' }, target: 'offscreen' }),
      undefined,
    );
  });

  await test('debug subscribers receive events until unsubscribe and tab removal', async () => {
    const page = createBackgroundRuntime();
    const sender = {
      tab: { id: 9 },
      url: 'http://localhost:18923/tests/stream-debug.html',
      frameId: 0,
    };
    const subscribed = dispatchWithReply(page, { type: 'asr:debug-subscribe', target: 'background' }, sender);
    assert.strictEqual(subscribed.response?.ok, true);

    const delivered = [];
    page.sandbox.chrome.tabs.sendMessage = async (tabId, message) => { delivered.push({ tabId, message }); };
    const emitDebug = () => page.messageListeners[0](
      { type: 'asr:debug', payload: { ev: 'lease' }, target: 'debug' },
      {},
      () => {},
    );
    const retained = emitDebug();
    assert.strictEqual(retained, false, 'debug telemetry is fire-and-forget');
    assert.strictEqual(delivered[0].tabId, 9);
    assert.strictEqual(delivered[0].message.type, 'asr:debug');
    assert.strictEqual(delivered[0].message.target, 'debug');
    assert.strictEqual(delivered[0].message.payload.ev, 'lease');
    assert.deepStrictEqual(delivered[0].message.payload, { ev: 'lease' });

    dispatchWithReply(page, { type: 'asr:debug-unsubscribe', target: 'background' }, sender);
    delivered.length = 0;
    emitDebug();
    assert.deepStrictEqual(delivered, []);

    dispatchWithReply(page, { type: 'asr:debug-subscribe', target: 'background' }, sender);
    page.tabRemovedListeners[0](9);
    delivered.length = 0;
    emitDebug();
    assert.deepStrictEqual(delivered, []);
  });

  const messages = fs.readFileSync(path.join(root, 'messaging/messages.js'), 'utf8');
  assert.match(messages, /HISTORY_ADD:\s*'asr:history-add'/);
  assert.match(messages, /DEBUG_SUBSCRIBE:\s*'asr:debug-subscribe'/);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
