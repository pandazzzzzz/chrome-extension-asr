'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');

function createBackgroundRuntime() {
  const installedListeners = [];
  const commandListeners = [];
  const messageListeners = [];
  const connectListeners = [];
  const tabRemovedListeners = [];
  const contexts = [];
  const storageSession = { values: {} };
  const calls = {
    syncGet: [],
    syncRemove: [],
    sidePanelOpen: [],
    openOptionsPage: [],
  };

  const sandbox = {
    console,
    Date,
    URL,
    setTimeout,
    clearTimeout,
    importScripts: (...files) => {
      for (const file of files) {
        const resolved = path.resolve(root, 'background', file);
        vm.runInContext(fs.readFileSync(resolved, 'utf8'), sandbox, { filename: file });
      }
    },
    chrome: {
      runtime: {
        onMessage: { addListener: (listener) => messageListeners.push(listener) },
        onConnect: { addListener: (listener) => connectListeners.push(listener) },
        onInstalled: { addListener: (listener) => installedListeners.push(listener) },
        sendMessage: async () => ({ ok: true }),
        getURL: (file) => `chrome-extension://test/${file}`,
        getContexts: async () => contexts,
        openOptionsPage: async () => {
          calls.openOptionsPage.push({});
        },
      },
      storage: {
        session: {
          async get(key) { return { [key]: storageSession.values[key] }; },
          async set(values) { Object.assign(storageSession.values, values); },
        },
        sync: {
          async get(keys, callback) {
            calls.syncGet.push(keys);
            const result = keys.includes('data')
              ? { data: storageSession.values.data }
              : {};
            callback?.(result);
            return result;
          },
          async remove(keys) { calls.syncRemove.push(keys); },
        },
      },
      offscreen: {
        createDocument: async () => contexts.push({}),
        closeDocument: async () => contexts.pop(),
      },
      tabCapture: { getMediaStreamId: async () => 'stream-id' },
      tabs: {
        query: async () => [{ id: 1 }],
        sendMessage: async () => undefined,
        onRemoved: { addListener: (listener) => tabRemovedListeners.push(listener) },
      },
      commands: { onCommand: { addListener: (listener) => commandListeners.push(listener) } },
      sidePanel: {
        open: async (options) => {
          calls.sidePanelOpen.push(options);
        },
      },
      windows: { WINDOW_ID_CURRENT: -2 },
    },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(
    fs.readFileSync(path.join(root, 'background/background.js'), 'utf8'),
    sandbox,
    { filename: 'background/background.js' },
  );

  return {
    sandbox,
    calls,
    contexts,
    installedListeners,
    commandListeners,
    messageListeners,
    connectListeners,
    tabRemovedListeners,
    storageSession,
  };
}

module.exports = { createBackgroundRuntime };
