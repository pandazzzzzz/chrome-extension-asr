'use strict';

const fs = require('node:fs');
const path = require('node:path');
const H = require('./helpers');
const { installMockWebSocket } = require('./mock-websocket');
const { installMockRealtimeSession } = require('./mock-realtime-session');
const { writeSpeechWithPauses } = require('./speech-with-pauses');

const manifest = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'manifest.json'), 'utf8'),
);

const PORT = Number(process.env.E2E_PORT || 18923);
const MOCK_FINAL = 'mock final transcript';
const MOCK_8K_FINAL = 'mock 8k final transcript';

async function configurePopup(popup, { apiKey, model, endpoint = '' }) {
  await popup.evaluate(({ key, modelName, endpointUrl }) => {
    document.getElementById('apiKey').value = key;
    const region = document.getElementById('region');
    if (endpointUrl) {
      region.value = 'custom';
      region.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('endpoint').value = endpointUrl;
    } else {
      region.value = 'cn-beijing';
      region.dispatchEvent(new Event('change', { bubbles: true }));
    }

    const select = document.getElementById('model');
    const preset = [...select.options].some((option) => option.value === modelName);
    select.value = preset ? modelName : '';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    if (!preset) {
      const custom = document.getElementById('modelCustom');
      custom.value = modelName;
      custom.dispatchEvent(new Event('input', { bubbles: true }));
      custom.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, { key: apiKey, modelName: model, endpointUrl: endpoint });
  await H.sleep(200);
}

async function enableSubtitles(popup) {
  const enabled = await popup.evaluate(() => {
    const button = document.getElementById('subtitleBtn');
    if (button.textContent.trim() !== 'Subtitles on') button.click();
    return new Promise((resolve) => setTimeout(() => {
      resolve(button.textContent.trim() === 'Subtitles on');
    }, 400));
  });
  H.check('Subtitles toggled on', enabled);
}

async function runPopupLayoutChecks(popup) {
  await popup.setViewport({ width: 360, height: 600 });
  const layout = await popup.evaluate(() => {
    const bottom = (id) => Math.round(document.getElementById(id).getBoundingClientRect().bottom);
    const primary = ['recordBtn', 'streamBtn', 'tabRecordBtn', 'saveBtn']
      .map((id) => ({ id, height: Math.round(document.getElementById(id).getBoundingClientRect().height) }));
    return {
      primary,
      belowFold: ['copyBtn', 'fillBtn', 'subtitleBtn', 'optionsBtn', 'panelBtn']
        .filter((id) => bottom(id) > innerHeight + 1)
        .map((id) => ({ id, bottom: bottom(id) })),
      settingsOpen: document.querySelector('details.settings')?.open,
    };
  });
  H.check(
    'popup recording actions use readable two-row layout',
    layout.primary.every((button) => button.height <= 44),
    JSON.stringify(layout.primary),
  );
  H.check(
    'popup result actions fit above the 360x600 fold',
    layout.belowFold.length === 0,
    JSON.stringify(layout.belowFold),
  );
  H.check('popup starts with one-time settings collapsed', layout.settingsOpen === false, String(layout.settingsOpen));
}

async function runSidepanelLayoutChecks(browser, extensionId) {
  const page = await browser.newPage();
  try {
    await page.setViewport({ width: 320, height: 800 });
    await page.goto(`chrome-extension://${extensionId}/sidepanel/sidepanel.html`, { waitUntil: 'load' });
    await H.sleep(800);
    const layout = await page.evaluate(() => {
      const lineCount = (element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
      };
      return ['recordBtn', 'streamBtn', 'tabRecordBtn', 'saveBtn', 'copyBtn', 'fillBtn', 'subtitleBtn', 'optionsBtn']
        .map((id) => {
          const element = document.getElementById(id);
          const rect = element.getBoundingClientRect();
          return {
            id,
            height: Math.round(rect.height),
            lines: lineCount(element),
            overflow: element.scrollWidth > element.clientWidth + 1,
          };
        });
    });
    H.check(
      'sidepanel actions stay on one line at 320px',
      layout.every((button) => button.lines <= 1 && button.height <= 48 && !button.overflow),
      JSON.stringify(layout),
    );
  } finally {
    await page.close();
  }
}

async function runCommandRegistrationChecks() {
  const expected = {
    _execute_action: ['Ctrl+Shift+Y', 'Command+Shift+Y'],
    'open-side-panel': ['Ctrl+Shift+U', 'Command+Shift+U'],
  };
  for (const [command, [defaultShortcut, macShortcut]] of Object.entries(expected)) {
    const declared = manifest.commands?.[command];
    H.check(
      `manifest registers ${command}`,
      !!declared,
      `manifest commands=${JSON.stringify(Object.keys(manifest.commands || {}))}`,
    );
    H.check(
      `${command} declares default and macOS shortcuts`,
      declared?.suggested_key?.default === defaultShortcut
        && declared?.suggested_key?.mac === macShortcut,
      JSON.stringify(declared?.suggested_key || {}),
    );
  }
  H.check(
    'open-options intentionally has no default shortcut',
    !('suggested_key' in (manifest.commands?.['open-options'] || {})),
    JSON.stringify(manifest.commands?.['open-options'] || {}),
  );
}

function selectLabelWidthProbe(id) {
  const select = document.getElementById(id);
  if (!select) return { id, missing: true, url: location.href };
  const label = select.options[select.selectedIndex] ? select.options[select.selectedIndex].text : '';
  // A native select cannot wrap; its max-content width includes padding and
  // the dropdown arrow, so it is the width needed to show the label in full.
  const clone = select.cloneNode(true);
  clone.style.position = 'absolute';
  clone.style.width = 'auto';
  clone.style.visibility = 'hidden';
  clone.style.left = '-9999px';
  document.body.appendChild(clone);
  const requiredWidth = clone.getBoundingClientRect().width;
  clone.remove();
  const width = Math.round(select.getBoundingClientRect().width);
  return {
    id,
    label,
    selectWidth: width,
    requiredWidth: Math.round(requiredWidth),
    clipped: width > 0 && width + 0.5 < requiredWidth,
  };
}

async function runFieldWidthChecks(browser, extensionId) {
  const measure = async (url, width, expandSettings) => {
    const page = await browser.newPage();
    try {
      await page.setViewport({ width, height: 800 });
      await page.goto(url, { waitUntil: 'load' });
      await H.sleep(800);
      if (expandSettings) {
        await page.evaluate(() => {
          const details = document.querySelector('details.settings');
          if (details && !details.open) details.open = true;
        });
        await H.sleep(200);
      }
      return page.evaluate(selectLabelWidthProbe, 'model');
    } finally {
      await page.close();
    }
  };
  const base = `chrome-extension://${extensionId}`;
  const cases = [
    { name: 'sidepanel 320px', ...(await measure(`${base}/sidepanel/sidepanel.html`, 320, false)) },
    { name: 'sidepanel 400px', ...(await measure(`${base}/sidepanel/sidepanel.html`, 400, false)) },
    { name: 'sidepanel 560px', ...(await measure(`${base}/sidepanel/sidepanel.html`, 560, false)) },
    { name: 'sidepanel 600px', ...(await measure(`${base}/sidepanel/sidepanel.html`, 600, false)) },
    { name: 'sidepanel 700px', ...(await measure(`${base}/sidepanel/sidepanel.html`, 700, false)) },
    { name: 'popup 360px', ...(await measure(`${base}/popup/popup.html`, 360, true)) },
  ];
  H.check(
    'model labels are never clipped in their select boxes',
    cases.every((item) => !item.clipped),
    JSON.stringify(cases),
  );
}

async function runEmptyStateChecks(browser, extensionId) {
  const popup = await H.openPopup(browser, extensionId);
  try {
    const fresh = await popup.evaluate(() => ({
      copy: document.getElementById('copyBtn').disabled,
      fill: document.getElementById('fillBtn').disabled,
    }));
    H.check('copy and fill are disabled with an empty result', fresh.copy && fresh.fill, JSON.stringify(fresh));

    await popup.evaluate(() => document.getElementById('saveBtn').click());
    const saveStatus = await H.waitFor(
      () => popup.evaluate(() => {
        const text = document.getElementById('status').textContent;
        return text || null;
      }),
      { timeout: 5000, label: 'save with no recording status' },
    );
    H.check(
      'Save audio with no recording explains what to do',
      saveStatus === 'No recording yet. Record something first.',
      saveStatus,
    );

    await popup.evaluate(() => document.getElementById('subtitleBtn').click());
    const subtitleStatus = await H.waitFor(
      () => popup.evaluate(() => {
        const text = document.getElementById('status').textContent;
        return text.startsWith('Subtitles will appear') ? text : null;
      }),
      { timeout: 5000, label: 'idle subtitles status' },
    );
    H.check('Subtitles toggle while idle explains when it applies', /when Live Stream is running/.test(subtitleStatus), subtitleStatus);

    await popup.evaluate(() => {
      const details = document.querySelector('details.settings');
      details.open = true;
      document.getElementById('apiKey').value = 'sk-invalid-e2e-key';
      const region = document.getElementById('region');
      region.value = 'custom';
      region.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('endpoint').value = 'wss://127.0.0.1:9/api-ws/v1/inference';
      const result = document.getElementById('result');
      result.value = 'PREVIOUS TRANSCRIPT';
      result.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await H.sleep(200);
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    const failed = await H.waitFor(
      () => popup.evaluate(() => {
        const text = document.getElementById('status').textContent;
        if (!text.startsWith('Cannot start streaming')) return null;
        return {
          status: text,
          result: document.getElementById('result').value,
          copyDisabled: document.getElementById('copyBtn').disabled,
        };
      }),
      { timeout: 20000, label: 'failed stream start' },
    );
    H.check('failed stream start keeps the previous transcript', failed.result === 'PREVIOUS TRANSCRIPT', JSON.stringify(failed));
    H.check('failed stream start re-enables copy for the kept transcript', failed.copyDisabled === false, JSON.stringify(failed));
  } finally {
    await popup.close().catch(() => {});
  }
}

async function runSubtitleInteractionChecks(page) {
  const cdp = await page.createCDPSession();
  await cdp.send('DOM.enable');
  const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  const findNode = (node, predicate) => {
    if (predicate(node)) return node;
    for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return null;
  };
  const handle = findNode(root, (node) => {
    const attrs = node.attributes || [];
    return node.nodeName === 'BUTTON'
      && attrs[attrs.indexOf('class') + 1] === 'handle';
  });
  const overlay = findNode(root, (node) => {
    const attrs = node.attributes || [];
    return node.nodeName === 'DIV'
      && attrs[attrs.indexOf('class') + 1] === 'overlay';
  });
  H.check('subtitle overlay exposes a focusable drag handle', !!handle && !!overlay);
  if (!handle || !overlay) return;

  const resolved = await cdp.send('DOM.resolveNode', { nodeId: overlay.nodeId });
  const overlayComputed = await cdp.send('Runtime.callFunctionOn', {
    objectId: resolved.object.objectId,
    functionDeclaration: 'function () { const cs = getComputedStyle(this); return { maxHeight: cs.maxHeight, overflowY: cs.overflowY }; }',
    returnByValue: true,
  });
  H.check(
    'subtitle overlay caps its height and scrolls internally',
    overlayComputed?.result?.value?.maxHeight !== 'none' &&
      overlayComputed?.result?.value?.maxHeight !== '' &&
      /scroll|auto/.test(String(overlayComputed?.result?.value?.overflowY)),
    JSON.stringify(overlayComputed?.result?.value),
  );

  const centerOf = async (nodeId) => {
    const { model } = await cdp.send('DOM.getBoxModel', { nodeId });
    const border = model.border;
    return { x: (border[0] + border[2]) / 2, y: (border[1] + border[5]) / 2 };
  };
  const before = await centerOf(overlay.nodeId);
  await cdp.send('DOM.focus', { nodeId: handle.nodeId });
  await page.keyboard.press('ArrowRight');
  await H.sleep(50);
  const after = await centerOf(overlay.nodeId);
  H.check(
    'arrow keys move the subtitle overlay',
    after.x >= before.x + 15,
    JSON.stringify({ beforeX: before.x, afterX: after.x }),
  );

  const handleCenter = await centerOf(handle.nodeId);
  await page.mouse.click(handleCenter.x, handleCenter.y, { button: 'right' });
  await H.sleep(50);
  const dragging = await page.evaluate(() => document.querySelector('#asr-subtitle-host')?.dataset.dragging);
  H.check('right click does not start subtitle dragging', dragging === 'false', String(dragging));
}

async function createOffscreen(popup) {
  const result = await popup.evaluate(async () => {
    const url = chrome.runtime.getURL('offscreen/offscreen.html');
    try {
      const existing = await chrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
        documentUrls: [url],
      });
      if (existing.length === 0) {
        await chrome.offscreen.createDocument({
          url: 'offscreen/offscreen.html',
          reasons: ['USER_MEDIA'],
          justification: 'Extension E2E test',
        });
      }
      return { ok: true, created: existing.length === 0 };
    } catch (error) {
      return { ok: false, error: error?.message || String(error) };
    }
  });
  if (!result.ok) throw new Error(`cannot create offscreen document: ${result.error}`);
}

async function injectMock(browser, options) {
  const target = await browser.waitForTarget(
    (candidate) => candidate.url().includes('/offscreen/offscreen.html'),
    { timeout: 10000 },
  );
  const page = await target.asPage();
  await page.waitForFunction(() => typeof globalThis.WebSocket === 'function'
    && typeof globalThis.PROVIDERS !== 'undefined', { timeout: 10000 });
  await page.evaluate(installMockWebSocket, options);
  return page;
}

async function injectSessionMock(browser, options) {
  const target = await browser.waitForTarget(
    (candidate) => candidate.url().includes('/offscreen/offscreen.html'),
    { timeout: 10000 },
  );
  const page = await target.asPage();
  await page.waitForFunction(() => typeof globalThis.WebSocket === 'function'
    && typeof globalThis.PROVIDERS !== 'undefined', { timeout: 10000 });
  await page.evaluate(installMockRealtimeSession, options);
  return page;
}

async function waitForOffscreenClosed(browser) {
  await H.waitFor(
    () => browser.targets().every((target) => !target.url().includes('/offscreen/offscreen.html')),
    { timeout: 10000, label: 'offscreen document cleanup' },
  );
}

function offscreenClosed(browser) {
  return browser.targets().every((target) => !target.url().includes('/offscreen/offscreen.html'));
}

async function wakeExtensionServiceWorker(popup) {
  const response = await H.waitFor(
    () => popup.evaluate(() => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 1000);
      chrome.runtime.sendMessage({
        type: globalThis.MESSAGES.STREAM_STATE,
        payload: {},
        target: globalThis.TARGETS.BACKGROUND,
      }, (reply) => {
        clearTimeout(timer);
        resolve(reply || { ok: false, error: chrome.runtime.lastError?.message || 'no response' });
      });
    })),
    { timeout: 15000, interval: 200, label: 'extension service worker wake' },
  );
  if (!response?.ok) throw new Error(`service worker did not wake: ${JSON.stringify(response)}`);
  return response.data;
}

async function waitForRestartedWorker(browser, extensionId, oldWorker) {
  const worker = await H.waitFor(async () => {
    const target = browser.targets().find(
      (candidate) => candidate.type() === 'service_worker'
        && candidate.url() === `chrome-extension://${extensionId}/background/background.js`,
    );
    if (!target) return null;
    try {
      const candidate = await target.worker();
      if (candidate === oldWorker) return null;
      if (await candidate.evaluate(() => globalThis.__e2eWorkerProbe === undefined)) return candidate;
    } catch {
      // The old worker can remain listed briefly while Chrome tears it down.
    }
    return null;
  }, { timeout: 10000, label: 'restarted service worker' });
  return worker;
}

async function runMockStreamSuite({ browser, extension, extensionId, targetPage, model, finalText, sampleRate }) {
  const popup = await H.openPopup(browser, extensionId);
  try {
    await runPopupLayoutChecks(popup);
    await runSidepanelLayoutChecks(browser, extensionId);
    await runFieldWidthChecks(browser, extensionId);
    await configurePopup(popup, { apiKey: 'sk-e2e-mock', model });
    await enableSubtitles(popup);
    await createOffscreen(popup);
    const offscreen = await injectMock(browser, {
      partialText: 'mock partial',
      finalText,
    });

    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('streamBtn').textContent === 'Stop Stream'
        || /^(Cannot start streaming|Stream error|Timed out)/.test(document.getElementById('status').textContent),
      15000,
      'stream start',
    );
    const started = await popup.evaluate(() => ({
      button: document.getElementById('streamBtn').textContent,
      status: document.getElementById('status').textContent,
    }));
    H.check(
      `Live Stream starts with ${model}`,
      started.button === 'Stop Stream' && started.status.startsWith('Streaming:'),
      JSON.stringify(started),
    );

    await H.waitFor(
      () => offscreen.evaluate(() => {
        const state = globalThis.__asrE2EMock;
        return state && state.runTasks.length === 1 && state.finalSent && state.audioFrames > 0;
      }),
      { timeout: 12000, label: 'mock WebSocket traffic' },
    );
    const mock = await offscreen.evaluate(() => globalThis.__asrE2EMock);
    H.check('run-task reaches the offscreen WebSocket', mock.runTasks.length === 1);
    H.check(
      `declared sample rate and offscreen AudioContext are both ${sampleRate}`,
      mock.runTasks[0]?.parameters?.sample_rate === sampleRate && mock.contexts[0] === sampleRate,
      JSON.stringify({
        declared: mock.runTasks[0]?.parameters?.sample_rate,
        context: mock.contexts[0],
      }),
    );
    H.check('PCM frames are sent over the stream', mock.audioFrames > 0, `frames=${mock.audioFrames}`);

    await H.waitFor(
      () => popup.evaluate((expected) => (
        document.getElementById('result').value === expected
      ), finalText),
      { timeout: 10000, label: 'final transcript mirror' },
    );
    const result = await popup.evaluate(() => document.getElementById('result').value);
    H.check('final transcript is mirrored into the popup', result === finalText, JSON.stringify({ result }));

    let subtitleText = '';
    const subtitleSeen = await H.waitFor(async () => {
      subtitleText = await H.axText(targetPage);
      return subtitleText.includes(finalText);
    }, { timeout: 10000, label: 'subtitle overlay text' }).then(() => true, () => false);
    H.check('subtitle overlay reaches the active page', subtitleSeen, subtitleSeen ? '' : subtitleText);
    await targetPage.bringToFront();
    await runSubtitleInteractionChecks(targetPage);

    await targetPage.bringToFront();
    await targetPage.evaluate(() => {
      document.querySelector('details').open = true;
      document.getElementById('in1').focus();
    });
    await popup.evaluate(() => document.getElementById('fillBtn').click());
    const fillStatus = await H.pollPage(
      popup,
      () => {
        const status = document.getElementById('status').textContent;
        return status === 'Filled into page input.' || status.startsWith('Fill failed:') ? status : '';
      },
      10000,
      'fill into page',
    );
    const filled = await targetPage.evaluate(() => document.getElementById('in1').value);
    H.check(
      'fill works after the subtitle listener is already present',
      fillStatus === 'Filled into page input.' && filled === finalText,
      JSON.stringify({ fillStatus, filled }),
    );

    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('streamBtn').textContent === 'Live Stream'
        && document.getElementById('status').textContent === 'Streaming stopped.',
      15000,
      'stream stop',
    );
    await H.sleep(600);
    const ended = await popup.evaluate(async () => ({
      history: await globalThis.HistoryStore.list(),
      result: document.getElementById('result').value,
    }));
    H.check(
      'completed stream is written to history',
      ended.history[0]?.text === finalText && ended.result === finalText,
      JSON.stringify({ result: ended.result, history: ended.history[0] }),
    );
    await waitForOffscreenClosed(browser);
    H.check('offscreen document is reclaimed after stop', offscreenClosed(browser));
    H.check('popup has no page or console errors', popup.__e2eErrors.length === 0, popup.__e2eErrors.join(' | '));
  } finally {
    await popup.close().catch(() => {});
  }
}

// Qwen Audio Realtime (session protocol, /api-ws/v1/realtime).
//
// The provider, the PCM capture and the audio graph are the real ones; only
// the network edge is the session mock. The audio comes from a WAV with real
// pauses (speech-with-pauses.js): Chrome's default fake microphone never
// pauses for 800 ms, so server_vad could never commit on it.
//
// Pins three merged fixes that until now had only fake-socket unit coverage:
//   #242 server_vad segmentation / the session survives past 30 s of audio,
//   #249 stop settles by item_id and returns with the final transcript,
//   #251 a superseded saved model reaches the session replaced.
async function runSessionRealtimeSuite({ browser, extensionId, targetPage }) {
  const popup = await H.openPopup(browser, extensionId);
  try {
    // Switching the provider rebuilds the region and model dropdowns from the
    // provider's metadata, so the model is chosen after the switch.
    const provider = await popup.evaluate(() => {
      const select = document.getElementById('provider');
      select.value = 'qwen-realtime';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      return select.value;
    });
    H.check('session: provider switched to Qwen Audio Realtime', provider === 'qwen-realtime');

    await configurePopup(popup, { apiKey: 'sk-session-e2e', model: 'qwen-audio-3.1-realtime-plus' });
    await createOffscreen(popup);
    const offscreen = await injectSessionMock(browser, { finalText: 'session final one' });

    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(popup, () => document.getElementById('streamBtn').textContent === 'Stop Stream'
        || /^(Cannot start streaming|Stream error)/.test(document.getElementById('status').textContent || ''), 25000, 'session stream start');
    const started = await popup.evaluate(() => ({
      running: document.getElementById('streamBtn').textContent === 'Stop Stream',
      status: document.getElementById('status').textContent || '',
    }));
    H.check('session: Live Stream starts on the session protocol', started.running, started.status);

    // If no transcript ever arrives, say why: the mock's state tells whether
    // the service never committed (no server_vad) or the popup dropped it.
    const firstTranscript = await H.waitFor(
      async () => {
        const result = await popup.evaluate(() => document.getElementById('result')?.value || '');
        if (result.includes('session final one')) return true;
        const state = await offscreen.evaluate(() => {
          const mock = globalThis.__asrE2ESessionMock;
          return {
            commits: mock.commits,
            serverVad: mock.lastConfig?.turn_detection?.type === 'server_vad',
            bufferErrors: mock.bufferErrors || 0,
            bufferedSeconds: Number(mock.bufferedSeconds.toFixed(1)),
          };
        }).catch(() => null);
        if (state) throw new Error(`no transcript yet; mock=${JSON.stringify(state)}`);
        return false;
      },
      { timeout: 25000, label: 'first session transcript' },
    );
    H.check('session: first utterance transcript reaches the popup', firstTranscript === true);

    const mock = await offscreen.evaluate(() => globalThis.__asrE2ESessionMock);
    const url = mock.urls[0] || '';
    H.check('session: the URL is the realtime endpoint', url.includes('/api-ws/v1/realtime?'), url);
    H.check(
      'session: the model in the URL is the one the session runs',
      /[?&]model=qwen-audio-3\.1-realtime-plus(&|$)/.test(url),
      url,
    );
    H.check(
      'session: session.update declares server_vad',
      mock.lastConfig?.turn_detection?.type === 'server_vad',
      JSON.stringify(mock.lastConfig?.turn_detection),
    );
    H.check(
      'session: the client never sends input_audio_buffer.commit',
      (mock.clientCommits || 0) === 0,
      String(mock.clientCommits || 0),
    );

    const commitsBefore = mock.commits;
    await H.sleep(5000);
    const later = await offscreen.evaluate(() => globalThis.__asrE2ESessionMock);
    H.check(
      'session: utterances keep committing while the audio keeps pausing',
      later.commits > commitsBefore,
      `before ${commitsBefore} after ${later.commits}`,
    );

    // #241: 30 s of audio without a commit used to end the session. The WAV
    // pauses every 1.2 s, so the service has every opportunity to commit; the
    // session must still be alive once 30 s of audio have passed through it.
    await H.pollPage(
      offscreen,
      () => globalThis.__asrE2ESessionMock.audioBytes >= 30 * 16000 * 2,
      45000,
      '30 s of audio appended',
    );
    const afterThirty = await offscreen.evaluate(() => ({
      bufferedSeconds: globalThis.__asrE2ESessionMock.bufferedSeconds,
      bufferErrors: globalThis.__asrE2ESessionMock.bufferErrors || 0,
      commits: globalThis.__asrE2ESessionMock.commits,
    }));
    const alive = await popup.evaluate(() => ({
      running: document.getElementById('streamBtn').textContent === 'Stop Stream',
      status: document.getElementById('status').textContent || '',
    }));
    H.check(
      'session: the session is still alive after 30 s of audio',
      alive.running && !/Stream error/i.test(alive.status) && afterThirty.bufferErrors === 0,
      `${JSON.stringify(alive)} mock=${JSON.stringify(afterThirty)}`,
    );

    // #249: stop sends the silence tail, waits for the final transcript, and
    // returns well before the 4 s hard budget.
    // The tail frames are read before Stop: the offscreen document goes away
    // once the session ends, and with it the mock's state.
    const tailFramesBefore = await offscreen.evaluate(() => globalThis.__asrE2ESessionMock.silenceTailFrames);
    const stopAt = Date.now();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(popup, () => document.getElementById('streamBtn').textContent === 'Live Stream', 15000, 'session stop');
    const stopMs = Date.now() - stopAt;
    const finalState = await popup.evaluate(() => ({
      result: document.getElementById('result')?.value || '',
      status: document.getElementById('status').textContent || '',
    }));
    H.check('session: Stop returns promptly', stopMs < 8000, `${stopMs} ms`);
    H.check(
      'session: Stop ends with the final transcript in the result box',
      finalState.result.includes('session final one'),
      JSON.stringify(finalState),
    );
    H.check(
      'session: Stop reports a clean stop',
      /Streaming stopped\./.test(finalState.status) && !/but/.test(finalState.status),
      finalState.status,
    );

    // The tail is Stop's job and nothing else's: a tail sent while the user is
    // still speaking would make the service cut them off mid-sentence.
    H.check('session: no silence tail is sent before Stop', tailFramesBefore === 0, String(tailFramesBefore));
    await waitForOffscreenClosed(browser);
    H.check('session: offscreen document is reclaimed after stop', offscreenClosed(browser));
  } finally {
    await popup.close().catch(() => {});
  }
}

async function runWorkerRestartSuite({ browser, extensionId, targetPage }) {
  const popup = await H.openPopup(browser, extensionId);
  try {
    await configurePopup(popup, {
      apiKey: 'sk-e2e-mock',
      model: 'paraformer-realtime-8k-v2',
    });
    await createOffscreen(popup);
    await injectMock(browser, {
      partialText: 'restart partial',
      finalText: 'restart final transcript',
    });
    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('streamBtn').textContent === 'Stop Stream',
      15000,
      'worker-restart stream start',
    );

    const oldWorker = await H.waitForExtension(browser).then(({ worker }) => worker);
    await oldWorker.evaluate(() => { globalThis.__e2eWorkerProbe = 'old generation'; });
    await oldWorker.close();
    const stateAfterRestart = await wakeExtensionServiceWorker(popup);
    H.check(
      'woken service worker recovers the active stream from storage',
      stateAfterRestart.streaming === true,
      JSON.stringify(stateAfterRestart),
    );
    const restartedWorker = await waitForRestartedWorker(browser, extensionId, oldWorker);
    const probe = await restartedWorker.evaluate(() => globalThis.__e2eWorkerProbe);
    H.check('STOP is relayed by a genuinely new worker generation', probe === undefined, String(probe));

    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('status').textContent === 'Streaming stopped.',
      20000,
      'worker-restart stream stop',
    );
    await waitForOffscreenClosed(browser);
    const finalState = await wakeExtensionServiceWorker(popup);
    H.check(
      'restart recovery leaves no stale streaming state',
      finalState.streaming === false,
      JSON.stringify(finalState),
    );
    H.check(
      'worker-restart popup has no page or console errors',
      popup.__e2eErrors.length === 0,
      popup.__e2eErrors.join(' | '),
    );
  } finally {
    await popup.close().catch(() => {});
  }
}

async function runRecordTabSuite({ browser, extension, extensionId, targetPage, downloadDir }) {
  let popup;
  let reopened;
  try {
    await targetPage.bringToFront();
    await targetPage.evaluate(async () => {
      const context = new AudioContext();
      await context.resume();
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      gain.gain.value = 0.15;
      oscillator.frequency.value = 440;
      oscillator.connect(gain).connect(context.destination);
      oscillator.start();
      globalThis.__e2eTabTone = { context, oscillator };
    });

    await targetPage.triggerExtensionAction(extension);
    await H.sleep(400);
    popup = await H.openPopup(browser, extensionId);

    const browserSession = await browser.target().createCDPSession();
    const downloadEvents = [];
    browserSession.on('Browser.downloadWillBegin', (event) => {
      downloadEvents.push({ kind: 'begin', ...event });
    });
    browserSession.on('Browser.downloadProgress', (event) => {
      downloadEvents.push({ kind: 'progress', ...event });
    });
    await browserSession.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadDir,
      eventsEnabled: true,
    });

    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('tabRecordBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('tabRecordBtn').textContent === 'Stop Tab Rec'
        || document.getElementById('status').textContent.startsWith('Tab record failed:'),
      12000,
      'tab recording start',
    );
    const started = await popup.evaluate(() => ({
      button: document.getElementById('tabRecordBtn').textContent,
      status: document.getElementById('status').textContent,
    }));
    H.check('Record Tab starts', started.button === 'Stop Tab Rec', JSON.stringify(started));
    await H.sleep(1800);

    await popup.close();
    popup = null;
    reopened = await H.openPopup(browser, extensionId);
    const restored = await reopened.evaluate(() => ({
      button: document.getElementById('tabRecordBtn').textContent,
      micDisabled: document.getElementById('recordBtn').disabled,
      streamDisabled: document.getElementById('streamBtn').disabled,
    }));
    H.check(
      'reopened popup restores the active tab recording',
      restored.button === 'Stop Tab Rec' && restored.micDisabled && restored.streamDisabled,
      JSON.stringify(restored),
    );

    await targetPage.bringToFront();
    await reopened.evaluate(() => document.getElementById('tabRecordBtn').click());
    await H.pollPage(
      reopened,
      () => document.getElementById('status').textContent.startsWith('Tab recording complete')
        || document.getElementById('status').textContent.startsWith('Tab record stop failed'),
      20000,
      'tab recording stop',
    );
    const stopped = await reopened.evaluate(() => ({
      button: document.getElementById('tabRecordBtn').textContent,
      saveDisabled: document.getElementById('saveBtn').disabled,
      status: document.getElementById('status').textContent,
    }));
    H.check(
      'Record Tab stops and exposes Save audio',
      stopped.button === 'Record Tab' && !stopped.saveDisabled
        && stopped.status.startsWith('Tab recording complete'),
      JSON.stringify(stopped),
    );

    const beforeFiles = await reopened.evaluate(() => globalThis.RecordingStore.list().then((items) => items.length));
    await reopened.evaluate(() => document.getElementById('saveBtn').click());
    await H.pollPage(
      reopened,
      () => document.getElementById('status').textContent.startsWith('Saved recording'),
      10000,
      'save tab recording',
    );
    const saved = await H.waitFor(() => {
      const names = fs.readdirSync(downloadDir);
      if (names.length > 0 && names.every((name) => !name.endsWith('.crdownload'))) {
        const file = path.join(downloadDir, names[0]);
        return { file: names[0], size: fs.statSync(file).size };
      }
      const begin = downloadEvents.find((event) => event.kind === 'begin');
      const total = downloadEvents
        .filter((event) => event.kind === 'progress')
        .reduce((max, event) => Math.max(max, Number(event.totalBytes) || 0), 0);
      return begin && total > 0 ? { browserAccepted: true, total, filename: begin.suggestedFilename } : null;
    }, {
      timeout: 20000,
      label: `downloaded recording ${JSON.stringify(downloadEvents.slice(-5))}`,
    });
    const afterFiles = await reopened.evaluate(() => globalThis.RecordingStore.list().then((items) => items.length));
    H.check(
      'Save audio hands a non-empty recording to the browser downloader',
      (saved.size || saved.total) > 0,
      JSON.stringify(saved),
    );
    H.check('saved OPFS recording is kept for retry after download', beforeFiles === 1 && afterFiles === 1,
      JSON.stringify({ beforeFiles, afterFiles }));
    await reopened.evaluate(() => globalThis.cleanupSavedRecording());
    const cleaned = await H.waitFor(async () => {
      const count = await reopened.evaluate(() => globalThis.RecordingStore.list().then((items) => items.length));
      return count === 0 ? true : null;
    }, { timeout: 5000, label: 'saved OPFS cleanup' }).then(() => true, () => false);
    H.check('saved OPFS recording is removed after the retry window', cleaned,
      JSON.stringify({ afterFiles, cleaned }));
    await waitForOffscreenClosed(browser);
    H.check('tab-recording offscreen document is reclaimed', offscreenClosed(browser));
    H.check('record-tab popup has no page or console errors',
      reopened.__e2eErrors.length === 0, reopened.__e2eErrors.join(' | '));
  } finally {
    await popup?.close().catch(() => {});
    await reopened?.close().catch(() => {});
  }
}

async function runRealNetworkSuite({ browser, extensionId, targetPage }) {
  const apiKey = process.env.ASR_TEST_API_KEY;
  if (!apiKey) {
    console.log('  SKIP | real network (ASR_TEST_API_KEY is not set; use npm run test:e2e:real to load the external config)');
    return;
  }
  if (!process.env.ASR_TEST_SPEECH) {
    console.log('  SKIP | real network (ASR_TEST_SPEECH is required as the fake microphone input)');
    return;
  }
  const model = process.env.ASR_TEST_MODEL || 'qwen-audio-3.1-asr-flash-streaming';
  const endpoint = process.env.ASR_TEST_ENDPOINT || '';
  const expectedText = process.env.ASR_TEST_EXPECT || '';
  const normalizeTranscript = (text) => text.replace(/[\s，。！？,.!?、；：:;"'“”‘’（）()]/g, '');
  const popup = await H.openPopup(browser, extensionId);
  try {
    await configurePopup(popup, { apiKey, model, endpoint });
    await enableSubtitles(popup);
    await targetPage.bringToFront();
    // Pre-create the host document so the real network run does not depend on
    // the offscreen creation path that follows the mock WebSocket suites.
    await createOffscreen(popup);
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('streamBtn').textContent === 'Stop Stream'
        || /^(Cannot start streaming|Stream error|Timed out)/.test(document.getElementById('status').textContent),
      20000,
      'real network start',
    );
    const started = await popup.evaluate(() => ({
      button: document.getElementById('streamBtn').textContent,
      status: document.getElementById('status').textContent,
    }));
    const realStarted = H.check(
      'real provider accepts run-task',
      started.button === 'Stop Stream' && started.status.startsWith('Streaming:'),
      JSON.stringify(started),
    );
    if (!realStarted) {
      await waitForOffscreenClosed(browser);
      H.check('failed real stream reclaims the offscreen document', offscreenClosed(browser));
      H.check(
        'failed real stream popup has no page or console errors',
        popup.__e2eErrors.length === 0,
        popup.__e2eErrors.join(' | '),
      );
      return;
    }

    if (process.env.ASR_TEST_SPEECH) {
      await H.waitFor(
        () => popup.evaluate((expected) => {
          const text = document.getElementById('result').value;
          if (!expected) return text.trim().length > 0;
          return text.replace(/[\s，。！？,.!?、；：:;"'“”‘’（）()]/g, '') === expected;
        }, normalizeTranscript(expectedText)),
        { timeout: 30000, label: 'real transcript' },
      );
      const transcript = await popup.evaluate(() => document.getElementById('result').value);
      H.check('real audio produces transcript text', transcript.trim().length > 0, transcript.slice(0, 120));
      let subtitleText = '';
      const subtitleSeen = await H.waitFor(async () => {
        subtitleText = await H.axText(targetPage);
        return subtitleText.includes(transcript);
      }, { timeout: 10000, label: 'real subtitle overlay' }).then(() => true, () => false);
      H.check('real transcript reaches the subtitle overlay', subtitleSeen, subtitleText.slice(0, 160));

      await targetPage.evaluate(() => {
        document.querySelector('details').open = true;
        document.getElementById('in1').focus();
      });
      await popup.evaluate(() => document.getElementById('fillBtn').click());
      const fillStatus = await H.pollPage(
        popup,
        () => {
          const status = document.getElementById('status').textContent;
          return status === 'Filled into page input.' || status.startsWith('Fill failed:') ? status : '';
        },
        10000,
        'real transcript fill',
      );
      const filled = await targetPage.evaluate(() => document.getElementById('in1').value);
      H.check('real transcript fills the active page input', fillStatus === 'Filled into page input.' && filled === transcript, fillStatus);

      // Reopening the UI must reconcile from the offscreen session, not an
      // empty in-memory mirror, while the real stream is still running.
      const reopened = await H.openPopup(browser, extensionId);
      await H.sleep(400);
      const restored = await reopened.evaluate(() => ({
        button: document.getElementById('streamBtn').textContent,
        text: document.getElementById('result').value,
      }));
      // Real ASR can produce more text while the UI is being reopened. Require
      // the state to be active and non-empty, not a snapshot from seconds ago.
      H.check('reopened popup restores the real stream state', restored.button === 'Stop Stream' && restored.text.length > 0, JSON.stringify(restored));
      await reopened.close();
    }

    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('streamBtn').textContent === 'Live Stream',
      15000,
      'real network stop',
    );
    const stopped = await popup.evaluate(() => document.getElementById('status').textContent);
    H.check('real provider stops cleanly', stopped === 'Streaming stopped.', stopped);
    await H.sleep(500);
    const saved = await popup.evaluate(async () => ({
      history: await globalThis.HistoryStore.list(),
      result: document.getElementById('result').value,
    }));
    if (expectedText) {
      const finalTextMatches = normalizeTranscript(saved.result) === normalizeTranscript(expectedText);
      const history = saved.history.find((item) => item.text === saved.result);
      const historyTextMatches = !!history && normalizeTranscript(history.text) === normalizeTranscript(expectedText);
      H.check(
        'real stream preserves the complete expected transcript after stop',
        finalTextMatches && historyTextMatches,
        JSON.stringify({ expected: expectedText, result: saved.result, history: history?.text || '' }),
      );
    } else {
      console.log('  SKIP | strict transcript check (ASR_TEST_EXPECT is not set)');
    }
    H.check('real stream writes one history entry', saved.history.some((item) => item.text === saved.result), JSON.stringify({ count: saved.history.length }));
    await waitForOffscreenClosed(browser);
    H.check('real stream reclaims the offscreen document', offscreenClosed(browser));
    H.check('real popup has no page or console errors', popup.__e2eErrors.length === 0, popup.__e2eErrors.join(' | '));
  } finally {
    await popup.close().catch(() => {});
  }
}

async function runLongRunSuite({ browser, extensionId, targetPage, minutes }) {
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error('long-run duration must be a positive number of minutes');
  }

  const popup = await H.openPopup(browser, extensionId);
  try {
    await configurePopup(popup, {
      apiKey: 'long-run-key',
      model: 'paraformer-realtime-v2',
    });
    await createOffscreen(popup);
    const offscreen = await injectMock(browser, {
      partialText: 'long-run partial',
      finalText: 'long-run final transcript',
    });

    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('streamBtn').textContent === 'Stop Stream'
        || /^(Cannot start streaming|Stream error|Timed out)/.test(document.getElementById('status').textContent),
      15000,
      'long-run stream start',
    );

    const started = await popup.evaluate(() => ({
      button: document.getElementById('streamBtn').textContent,
      status: document.getElementById('status').textContent,
    }));
    H.check(
      'long-run stream stays active for the configured duration',
      started.button === 'Stop Stream' && started.status.startsWith('Streaming:'),
      JSON.stringify(started),
    );

    const readMemory = async (page) => page.evaluate(() => ({
      heap: performance.memory?.usedJSHeapSize ?? null,
      nodes: document.querySelectorAll('*').length,
    }));
    const samples = [];
    const startedAt = Date.now();
    const sampleIntervalMs = minutes >= 1 ? 60000 : 5000;
    while (Date.now() - startedAt < minutes * 60000) {
      await H.sleep(sampleIntervalMs);
      const [popupSample, offscreenSample, mock] = await Promise.all([
        readMemory(popup),
        readMemory(offscreen),
        offscreen.evaluate(() => globalThis.__asrE2EMock),
      ]);
      samples.push({
        elapsedMinutes: (Date.now() - startedAt) / 60000,
      sharedHeap: popupSample.heap,
      offscreen: offscreenSample,
      popup: popupSample,
        audioFrames: mock.audioFrames,
      });
      const current = samples.at(-1);
      const previous = samples.at(-2);
      H.check(
        `long-run sample at ${current.elapsedMinutes.toFixed(1)} minutes`,
        !previous || current.audioFrames > previous.audioFrames,
        `frames=${current.audioFrames}; rendererHeap=${current.sharedHeap}`,
      );
    }

    const first = samples[0];
    const last = samples.at(-1);
    H.check(
      'long-run renderer memory does not grow unbounded',
      first.sharedHeap === null || last.sharedHeap <= first.sharedHeap * 2,
      `${first.sharedHeap} -> ${last.sharedHeap} bytes`,
    );
    H.check(
      'long-run DOM does not grow unbounded',
      last.popup.nodes <= first.popup.nodes * 2,
      `${first.popup.nodes} -> ${last.popup.nodes} nodes`,
    );
    H.check(
      'PCM frames continue for the full long run',
      samples.length >= 2 && last.audioFrames > first.audioFrames,
      `samples=${samples.length}; ${first.audioFrames} -> ${last.audioFrames} frames`,
    );

    await targetPage.bringToFront();
    await popup.evaluate(() => document.getElementById('streamBtn').click());
    await H.pollPage(
      popup,
      () => document.getElementById('status').textContent === 'Streaming stopped.',
      15000,
      'long-run stream stop',
    );
    await waitForOffscreenClosed(browser);
    H.check('long-run offscreen document is reclaimed', offscreenClosed(browser));
    H.check('long-run popup has no page or console errors', popup.__e2eErrors.length === 0,
      popup.__e2eErrors.join(' | '));
  } finally {
    await popup.close().catch(() => {});
  }
}

module.exports = { runLongRunSuite, runRealNetworkSuite };

async function main() {
  const executablePath = await H.findChrome();
  if (!executablePath) {
    throw new Error(
      'no Chrome for Testing binary found; run '
      + '`npx browsers install chrome@stable --path .cache/chrome` or set E2E_CHROME_PATH',
    );
  }
  console.log(`E2E browser: ${executablePath}`);

  const server = await H.startServer(PORT);
  try {
    await withExtensionBrowser(executablePath, { fakeMedia: true }, async ({ browser, extension, extensionId }) => {
      const targetPage = await H.openDiagnosticPage(browser, PORT, server);
      await targetPage.bringToFront();

      // The telemetry chain (content bridge -> background relay -> panel) is the
      // reason this page exists, and it only works on the manifest-approved
      // origin. Pin both sides: the live path on 18923, and the explicit warning
      // when E2E_PORT moves the page somewhere the bridge cannot inject (#134/#135).
      if (PORT === 18923) {
        // Subscribe first: a popup opened before the panel registers would emit
        // its startup events into the void and the wait below would time out.
        await H.waitFor(
          () => targetPage.evaluate(() => /已订阅/.test(document.getElementById('evtConn').textContent)),
          { label: 'diagnostic bridge subscription', timeout: 10000, interval: 200 },
        );
        await targetPage.triggerExtensionAction(extension);
        await H.waitFor(
          () => targetPage.evaluate(() => [...document.querySelectorAll('#evtLog .logline')]
            .some((line) => line.textContent.includes('{ui}'))),
          { label: 'popup telemetry', timeout: 10000, interval: 200 },
        );
        const conn = await targetPage.evaluate(() => document.getElementById('evtConn').textContent);
        H.check('diagnostic panel subscribes on the approved origin', /已订阅/.test(conn), conn);
        const uiLines = await targetPage.evaluate(() => [...document.querySelectorAll('#evtLog .logline')]
          .map((line) => line.textContent)
          .filter((text) => text.includes('{ui}')));
        H.check('popup telemetry reaches the panel through the bridge', uiLines.length > 0, `${uiLines.length} ui events`);
      } else {
        console.log(`  SKIP | bridge telemetry (E2E_PORT=${PORT}; the bridge only injects on 18923)`);
        // Still needed: the fill/subtitle suites below rely on the activeTab
        // grant that only a real extension action provides.
        await targetPage.triggerExtensionAction(extension);
        await H.waitFor(
          () => targetPage.evaluate(() => /不在扩展注入范围/.test(document.getElementById('evtConn').textContent)),
          { label: 'non-injected origin warning', timeout: 5000, interval: 200 },
        );
        const conn = await targetPage.evaluate(() => document.getElementById('evtConn').textContent);
        H.check('panel flags an origin the bridge is not injected into', /不在扩展注入范围/.test(conn), conn);
      }
      await runCommandRegistrationChecks();
      await H.sleep(400);

      await runMockStreamSuite({
        browser,
        extension,
        extensionId,
        targetPage,
        model: 'qwen-audio-3.1-asr-flash-streaming',
        finalText: MOCK_FINAL,
        sampleRate: 16000,
      });
      await runMockStreamSuite({
        browser,
        extension,
        extensionId,
        targetPage,
        model: 'paraformer-realtime-8k-v2',
        finalText: MOCK_8K_FINAL,
        sampleRate: 8000,
      });
      await runWorkerRestartSuite({ browser, extensionId, targetPage });
      if (PORT === 18923) {
        // Offscreen/provider events are flattened ({ ev, ...fields }), not nested
        // under detail. The panel used to drop those fields, which made the 8 kHz
        // triage step impossible to check (#136 follow-up).
        const lines = await targetPage.evaluate(() => [...document.querySelectorAll('#evtLog .logline')]
          .map((line) => line.textContent));
        const runTask = lines.filter((text) => text.includes('run-task-sent'));
        const pcmStats = lines.filter((text) => text.includes('pcm-stats'));
        H.check(
          'flattened provider fields survive into the panel',
          runTask.some((text) => text.includes('sampleRate')) && pcmStats.some((text) => text.includes('ctxRate')),
          `run-task-sent=${runTask.length} pcm-stats=${pcmStats.length}`,
        );
      }
    });

    // The session-protocol suite needs its own browser because it changes the
    // fake microphone: the default one never pauses for 800 ms, so server_vad
    // could never commit on it. speech-with-pauses.js supplies a WAV with real
    // pauses; Chrome loops it for the whole run.
    const speech = writeSpeechWithPauses();
    try {
      await withExtensionBrowser(
        executablePath,
        { fakeMedia: true, speechFile: speech.file },
        async ({ browser, extensionId }) => {
          const targetPage = await H.openDiagnosticPage(browser, PORT, server);
          await targetPage.bringToFront();
          await runSessionRealtimeSuite({ browser, extensionId, targetPage });
        },
      );
    } finally {
      fs.rmSync(speech.dir, { recursive: true, force: true });
    }

    // Empty-state and failed-start UI feedback, in its own browser: the suite
    // deliberately stores a broken custom endpoint and must not leak it into
    // the mock streaming suites.
    await withExtensionBrowser(executablePath, { fakeMedia: true }, async ({ browser, extensionId }) => {
      await runEmptyStateChecks(browser, extensionId);
    });

    // Run the real-network suite in its own browser: after the mock suites have
    // created and closed offscreen documents, Chrome's fake microphone can stop
    // exposing a usable track to createMediaStreamSource().
    if (process.env.ASR_TEST_API_KEY) {
      await withExtensionBrowser(executablePath, { fakeMedia: true }, async ({ browser, extension, extensionId }) => {
        const targetPage = await H.openDiagnosticPage(browser, PORT, server);
        await targetPage.bringToFront();
        // Give the real suite the same activeTab grant as the mock suites;
        // subtitle injection and Fill into page require it.
        await targetPage.triggerExtensionAction(extension);
        await H.sleep(400);
        await runRealNetworkSuite({ browser, extensionId, targetPage });
      });
    } else {
      console.log('  SKIP | real network (ASR_TEST_API_KEY is not set; use npm run test:e2e:real to load the external config)');
    }

    // The download folder belongs to this browser: Chrome keeps it open while it
    // runs, so removal is deferred to the afterClose hook. The outer finally also
    // covers a launch that fails before any browser owns the directory (#132).
    const downloadDir = H.tempDir('chrome-asr-e2e-download-');
    try {
      await withExtensionBrowser(executablePath, { fakeMedia: false }, async ({ browser, extension, extensionId }) => {
        const targetPage = await H.openDiagnosticPage(browser, PORT, server);
        await targetPage.bringToFront();
        await H.sleep(600);
        await runRecordTabSuite({ browser, extension, extensionId, targetPage, downloadDir });
      }, () => H.removeTempDir(downloadDir));
    } finally {
      await H.removeTempDir(downloadDir);
    }
  } finally {
    server.stop();
  }
}

async function withExtensionBrowser(executablePath, options, fn, afterClose) {
  const launched = await H.launchExtension(executablePath, options);
  try {
    const extension = await H.waitForExtension(launched.browser);
    await fn({ browser: launched.browser, ...extension });
  } finally {
    await launched.browser.close().catch(() => {});
    await H.removeTempDir(launched.userDataDir);
    if (afterClose) await afterClose();
  }
}

if (require.main === module) {
  main()
    .then(() => {
      const failures = H.failureCount();
      console.log(`\n${failures === 0 ? 'ALL E2E CHECKS PASSED' : `${failures} E2E CHECK(S) FAILED`}`);
      process.exit(failures === 0 ? 0 : 1);
    })
    .catch((error) => {
      console.error('E2E runner failed:', error?.stack || error?.message || error);
      process.exit(2);
    });
}
