'use strict';

const assert = require('node:assert');
const { createBackgroundRuntime } = require('./background-runtime');

async function test(name, fn) {
  try {
    await fn();
    console.log(`PASS | ${name}`);
  } catch (error) {
    console.error(`FAIL | ${name} | ${error.message}`);
    process.exitCode = 1;
  }
}

async function flushAsync() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

(async () => {
  await test('install removes legacy sync data only when present', async () => {
    const page = createBackgroundRuntime();
    page.storageSession.values.data = { legacy: true };
    assert.strictEqual(page.installedListeners.length, 1);
    page.installedListeners[0]({ reason: 'install' });
    await flushAsync();
    assert.strictEqual(page.calls.syncGet.flat().join(','), 'data');
    assert.strictEqual(page.calls.syncRemove.flat().join(','), 'data');

    page.calls.syncGet.length = 0;
    page.calls.syncRemove.length = 0;
    delete page.storageSession.values.data;
    page.installedListeners[0]({ reason: 'install' });
    await flushAsync();
    assert.strictEqual(page.calls.syncGet.flat().join(','), 'data');
    assert.strictEqual(page.calls.syncRemove.length, 0);
  });

  await test('update and browser update do not remove sync data', async () => {
    const page = createBackgroundRuntime();
    for (const reason of ['update', 'browser_update']) {
      page.installedListeners[0]({ reason });
      await flushAsync();
    }
    assert.deepStrictEqual(page.calls.syncGet, []);
    assert.deepStrictEqual(page.calls.syncRemove, []);
  });

  await test('open-side-panel opens synchronously for the current window', async () => {
    const page = createBackgroundRuntime();
    assert.strictEqual(page.commandListeners.length, 1);
    page.commandListeners[0]('open-side-panel');
    assert.strictEqual(page.calls.sidePanelOpen.length, 1,
      'sidePanel.open must be called before the listener yields');
    assert.strictEqual(
      page.calls.sidePanelOpen[0]?.windowId,
      page.sandbox.chrome.windows.WINDOW_ID_CURRENT,
    );
    await flushAsync();
    assert.strictEqual(page.calls.sidePanelOpen.length, 1);
  });

  await test('open-options opens the options page', async () => {
    const page = createBackgroundRuntime();
    page.commandListeners[0]('open-options');
    await flushAsync();
    assert.strictEqual(page.calls.openOptionsPage.length, 1);
    assert.deepStrictEqual(page.calls.sidePanelOpen, []);
  });

  await test('unknown commands do not open panels or options', async () => {
    const page = createBackgroundRuntime();
    page.commandListeners[0]('unknown-command');
    await flushAsync();
    assert.deepStrictEqual(page.calls.sidePanelOpen, []);
    assert.deepStrictEqual(page.calls.openOptionsPage, []);
  });

  await test('reserved execute action is not handled by the command listener', async () => {
    const page = createBackgroundRuntime();
    page.commandListeners[0]('_execute_action');
    await flushAsync();
    assert.deepStrictEqual(page.calls.sidePanelOpen, []);
    assert.deepStrictEqual(page.calls.openOptionsPage, []);
  });
})();
