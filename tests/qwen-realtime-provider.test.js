'use strict';

// Session-protocol provider (transcription/providers/qwen-realtime.js) unit tests.
// Pure Node, no browser APIs, no network. A fake WebSocket records the URL and
// every frame the provider sends; server events are injected by each case to
// pin the onResult / onError / onEnd mapping.
//
// streaming.test.js covers the run-task family (qwen.js); this file covers the
// session family. They are different protocols and cannot substitute each other.

const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
require(path.join(root, 'shared/errors.js'));
require(path.join(root, 'transcription/providers/base.js'));
require(path.join(root, 'transcription/providers/qwen-realtime.js'));

const R = globalThis.QwenRealtimeProvider;
const FLASH = 'qwen-audio-3.1-realtime-flash';
const HOST = ['d', 'a', 's', 'h', 's', 'c', 'o', 'p', 'e'].join('');

function makeFakeSocket() {
  const sockets = [];
  class FakeSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      this.sent = [];
      this.bufferedAmount = 0;
      sockets.push(this);
    }
    send(data) { this.sent.push(data); }
    close() {
      this.readyState = 3;
      this.closeCalled = true;
      this.onclose?.({ wasClean: true, code: 1000, reason: '' });
    }
  }
  return { sockets, FakeSocket };
}

async function run(fn, afterConstruct) {
  const { sockets, FakeSocket } = makeFakeSocket();
  const prev = globalThis.WebSocket;
  globalThis.WebSocket = FakeSocket;
  if (afterConstruct) {
    const Original = FakeSocket;
    globalThis.WebSocket = class DrivenSocket extends Original {
      constructor(url) {
        super(url);
        queueMicrotask(() => afterConstruct(this));
      }
    };
  }
  try {
    return await fn(sockets);
  } finally {
    if (prev === undefined) delete globalThis.WebSocket;
    else globalThis.WebSocket = prev;
  }
}

function parseSent(socket) {
  return socket.sent.map((raw) => JSON.parse(raw));
}

let passed = 0;
let failed = 0;
function test(name, fn) {
  const done = () => {
    passed += 1;
    console.log('PASS | ' + name);
  };
  const bad = (error) => {
    failed += 1;
    console.log('FAIL | ' + name + ' | ' + (error && error.message));
  };
  const result = fn();
  if (result && typeof result.then === 'function') return result.then(done, bad);
  done();
  return undefined;
}

const pending = [];

pending.push(test('metadata: id, regions, whitelist, presets and default model', () => {
  assert.strictEqual(R.id, 'qwen-realtime');
  assert.strictEqual(R.supportsStreaming, true);
  assert.strictEqual(R.defaultStreamModel, FLASH);
  assert.deepStrictEqual(R.streamModels, [FLASH, 'qwen-audio-3.1-realtime-plus']);
  assert.deepStrictEqual(
    R.modelOptions.map((option) => option.model),
    [FLASH, 'qwen-audio-3.1-realtime-plus', ''],
    'preset list = whitelist + Custom sentinel, no quota/pricing in labels',
  );
  assert.deepStrictEqual(R.regions.map((region) => region.id), ['cn-beijing', 'ap-southeast-1', 'custom']);
  assert.strictEqual(R.endpointFor('cn-beijing'), `wss://${HOST}.aliyuncs.com/api-ws/v1/realtime`);
  assert.strictEqual(R.endpointFor('ap-southeast-1'), `wss://${HOST}-intl.aliyuncs.com/api-ws/v1/realtime`);
  assert.strictEqual(R.endpointFor('custom'), '');
  assert.strictEqual(R.endpointFor('nope'), R.regions[0].endpoint);
  assert.strictEqual(R.sampleRateFor(FLASH), 16000);
  assert.strictEqual(R.sampleRateFor(''), 16000);
  assert.ok(R.isStreamModel(FLASH));
  assert.ok(!R.isStreamModel('fun-asr-realtime'), 'run-task model must be rejected here');
}));

pending.push(test('metadata: session models are the documented DashScope ids', () => {
  // The whitelist and the default must be spelled exactly as the service
  // accepts them. Asserting against a shared constant lets a typo pass on both
  // sides at once, so the expected ids are written out here.
  assert.deepStrictEqual(R.streamModels, [
    'qwen-audio-3.1-realtime-flash',
    'qwen-audio-3.1-realtime-plus',
  ]);
  assert.strictEqual(R.defaultStreamModel, 'qwen-audio-3.1-realtime-flash');
  assert.ok(
    R.streamModels.includes(R.defaultStreamModel),
    'the default model must be selectable, otherwise every session fails',
  );
  for (const preset of R.modelOptions) {
    if (preset.model === '') continue;
    assert.ok(R.isStreamModel(preset.model), preset.model + ' must be whitelisted');
    assert.match(preset.model, /^qwen-audio-\d+\.\d+-realtime-(flash|plus)$/);
  }
}));

pending.push(test('validation: missing key, run-task model, empty custom endpoint, non-wss URL', () => {
  assert.throws(() => R.createStreamSession({ apiKey: '', model: FLASH, onResult() {} }), /API key/i);
  assert.throws(
    () => R.createStreamSession({ apiKey: 'k', model: 'fun-asr-realtime', onResult() {} }),
    /not usable with the session/,
  );
  assert.throws(
    () => R.createStreamSession({ apiKey: 'k', model: FLASH, endpoint: '', onResult() {} }),
    (error) => error.code === globalThis.Errors.NO_ENDPOINT.code,
  );
  assert.throws(
    () => R.createStreamSession({ apiKey: 'k', model: FLASH, endpoint: 'http://example.com/x', onResult() {} }),
    /wss:\/\//,
  );
}));

pending.push(test('handshake: URL carries model + api_key; session.update sent on session.created; ready resolves on session.updated', () => run(async (sockets) => {
  const events = [];
  const session = R.createStreamSession({
    apiKey: 'secret-key',
    model: FLASH,
    onResult() {},
    onEvent(event) { events.push(event); },
  });
  assert.strictEqual(sockets.length, 1);
  const url = new URL(sockets[0].url);
  assert.strictEqual(url.protocol, 'wss:');
  assert.strictEqual(url.pathname, '/api-ws/v1/realtime');
  assert.strictEqual(url.searchParams.get('model'), FLASH);
  assert.strictEqual(url.searchParams.get('api_key'), 'secret-key');
  assert.strictEqual(JSON.stringify(events).includes('secret-key'), false, 'telemetry must not leak the key');

  sockets[0].onopen();
  assert.deepStrictEqual(parseSent(sockets[0]), [], 'nothing is sent before session.created');
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.created' }) });
  const update = parseSent(sockets[0]);
  assert.strictEqual(update.length, 1);
  assert.strictEqual(update[0].type, 'session.update');
  assert.strictEqual(update[0].session.input_audio_format, 'pcm16');
  // server_vad is the service's default and the reason the session survives
  // long utterances. Push-to-talk (turn_detection: null) makes the client
  // responsible for every commit, and a client that only commits on Stop
  // trips the service's 30s limit on the input buffer.
  assert.deepStrictEqual(update[0].session.turn_detection, {
    type: 'server_vad',
    threshold: 0.5,
    silence_duration_ms: 800,
  });
  assert.deepStrictEqual(update[0].session.modalities, ['text']);
  assert.strictEqual(update[0].session.input_audio_transcription.model, 'fun-asr');

  let resolved = false;
  session.ready.then(() => { resolved = true; });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.updated' }) });
  await session.ready;
  assert.strictEqual(resolved, true);
  assert.strictEqual(JSON.stringify(events).includes('secret-key'), false);
  session.close();
})));

pending.push(test('results: delta prefers text and falls back to stash (Plus) without concatenating; completed transcript is final', () => run(async (sockets) => {
  const results = [];
  const session = R.createStreamSession({ apiKey: 'k', model: FLASH, onResult(r) { results.push(r); } });
  sockets[0].onopen();
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.created' }) });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.updated' }) });
  await session.ready;

  // Flash-style delta: confirmed text is in text, stash is the unconfirmed tail.
  sockets[0].onmessage({ data: JSON.stringify({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: 'item_1',
    text: '今天',
    stash: '天气XYZ',
  }) });
  assert.deepStrictEqual(results, [{ text: '今天', sentenceEnd: false, sentenceId: 'item_1' }]);
  // Plus-style delta: text is empty and everything arrives via stash.
  sockets[0].onmessage({ data: JSON.stringify({
    type: 'conversation.item.input_audio_transcription.delta',
    item_id: 'item_1',
    text: '',
    stash: '今天天气很好',
  }) });
  assert.deepStrictEqual(results[1], { text: '今天天气很好', sentenceEnd: false, sentenceId: 'item_1' });
  sockets[0].onmessage({ data: JSON.stringify({
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'item_1',
    transcript: '今天天气很好。',
  }) });
  assert.deepStrictEqual(results[2], { text: '今天天气很好。', sentenceEnd: true, sentenceId: 'item_1' });
  session.close();
})));

pending.push(test('sendAudio: only after session.updated, only Int16Array, base64 PCM, false under backpressure', () => run(async (sockets) => {
  const session = R.createStreamSession({ apiKey: 'k', model: FLASH, onResult() {} });
  const pcm = Int16Array.from([1, -1, 32767, -32768]);
  assert.strictEqual(session.sendAudio(pcm), false, 'not started yet');
  sockets[0].onopen();
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.created' }) });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.updated' }) });
  await session.ready;
  assert.strictEqual(session.sendAudio('not pcm'), false);
  const before = sockets[0].sent.length;
  assert.strictEqual(session.sendAudio(pcm), true);
  const frame = parseSent(sockets[0]).slice(before)[0];
  assert.strictEqual(frame.type, 'input_audio_buffer.append');
  assert.strictEqual(frame.event_id, 'audio_frame');
  const decoded = Buffer.from(frame.audio, 'base64');
  assert.deepStrictEqual([...decoded], [...Buffer.from(pcm.buffer)]);
  sockets[0].bufferedAmount = R.maxBufferedBytes;
  assert.strictEqual(session.sendAudio(pcm), false, 'backpressure must reject');
  session.close();
})));

pending.push(test('server error: AllocationQuota.FreeTierOnly maps to FREE_QUOTA_EXHAUSTED; onEnd fires once', () => run(async (sockets) => {
  const errors = [];
  const ends = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onError(error) { errors.push(error); },
    onEnd(reason) { ends.push(reason); },
    onResult() {},
  });
  sockets[0].onopen();
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.created' }) });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'session.updated' }) });
  await session.ready;
  sockets[0].onmessage({ data: JSON.stringify({
    type: 'error',
    error: { code: 'AllocationQuota.FreeTierOnly', message: 'free tier exhausted' },
  }) });
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0].code, globalThis.Errors.FREE_QUOTA_EXHAUSTED.code);
  assert.deepStrictEqual(ends, ['error']);
  sockets[0].onclose({ wasClean: false, code: 1006, reason: '' });
  sockets[0].onerror();
  assert.deepStrictEqual(ends, ['error'], 'onEnd must fire exactly once');
  session.close();
})));

pending.push(test('handshake failure before session.updated rejects ready and reports the error', () => run(async (sockets) => {
  const errors = [];
  const ends = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onError(error) { errors.push(error); },
    onEnd(reason) { ends.push(reason); },
    onResult() {},
  });
  sockets[0].onopen();
  sockets[0].onclose({ wasClean: false, code: 1006, reason: '' });
  await assert.rejects(session.ready, /handshake failed/i);
  assert.strictEqual(errors.length, 1);
  assert.deepStrictEqual(ends, ['error']);
})));

pending.push(test('stop(): flushes the tail with silence instead of a commit, then resolves once the session ends', () => run(async (sockets) => {
  const ends = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd(reason) { ends.push(reason); },
    onResult() {},
  });
  driveHandshake(sockets[0]);
  await session.ready;
  const stopPromise = session.stop();
  const frames = parseSent(sockets[0]);
  assert.ok(
    frames.every((frame) => frame.type !== 'input_audio_buffer.commit'),
    'server_vad ignores input_audio_buffer.commit',
  );
  const tail = frames.filter((frame) => frame.event_id === 'silence_frame');
  assert.ok(tail.length > 0, 'stop must append the silence the VAD needs to commit');
  for (const frame of tail) {
    assert.strictEqual(frame.type, 'input_audio_buffer.append');
    assert.deepStrictEqual([...Buffer.from(frame.audio, 'base64')], new Array(640).fill(0));
  }
  // The tail has to outlast the silence the session asks the service for,
  // otherwise the last utterance is never committed.
  assert.ok(tail.length * 320 >= R.silenceTailMs * 16, 'the tail must cover silence_duration_ms');
  sockets[0].onclose({ wasClean: true, code: 1000, reason: '' });
  await stopPromise;
  assert.deepStrictEqual(ends, ['closed']);
  session.close();
})));

function driveHandshake(socket) {
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: 'session.created' }) });
  socket.onmessage({ data: JSON.stringify({ type: 'session.updated' }) });
}

pending.push(test('stop(): waits for the transcript of the open utterance before it closes', () => run(async (sockets) => {
  const results = [];
  const ends = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd(reason) { ends.push(reason); },
    onResult(result) { results.push(result); },
  });
  driveHandshake(sockets[0]);
  await session.ready;
  // The user is still talking: the service has opened an utterance but has not
  // committed it yet, so its transcript is still to come.
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  const stopPromise = session.stop();
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed' }) });
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: '今天天气很好。',
    }),
  });
  await stopPromise;
  assert.deepStrictEqual(
    results.at(-1),
    { text: '今天天气很好。', sentenceEnd: true, sentenceId: 'item_1' },
    'the final transcript must survive the stop',
  );
  assert.deepStrictEqual(ends, ['closed']);
  assert.strictEqual(sockets[0].closeCalled, true, 'stop must close the socket');
})));

pending.push(test('stop(): returns without waiting when the service has nothing outstanding', () => run(async (sockets) => {
  const ends = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd(reason) { ends.push(reason); },
    onResult() {},
  });
  driveHandshake(sockets[0]);
  await session.ready;
  // The user never spoke: nothing was committed, so no transcript is missing
  // and the stop must not sit on its timeout.
  const stopPromise = session.stop();
  const started = Date.now();
  await stopPromise;
  assert.ok(Date.now() - started < R.stopTimeoutMs, 'stop must not wait for the timeout');
  assert.strictEqual(sockets[0].closeCalled, true, 'stop must close the socket');
  assert.deepStrictEqual(ends, ['closed']);
})));

pending.push(test('stop(): is idempotent — a second stop does not flush the tail twice', () => run(async (sockets) => {
  const session = R.createStreamSession({ apiKey: 'k', model: FLASH, onResult() {}, onEnd() {} });
  driveHandshake(sockets[0]);
  await session.ready;
  const first = session.stop();
  const tailAfterFirst = parseSent(sockets[0]).filter((f) => f.event_id === 'silence_frame').length;
  const second = session.stop();
  const tailAfterSecond = parseSent(sockets[0]).filter((f) => f.event_id === 'silence_frame').length;
  assert.ok(tailAfterFirst > 0, 'the first stop must flush the tail');
  assert.strictEqual(tailAfterSecond, tailAfterFirst, 'a second stop must not flush again');
  sockets[0].close();
  await Promise.all([first, second]);
})));

pending.push(test('a session longer than 30 s keeps transcribing: the service, not the client, ends the turn', () => run(async (sockets) => {
  const results = [];
  const errors = [];
  const ends = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onResult(result) { results.push(result); },
    onError(error) { errors.push(error); },
    onEnd(reason) { ends.push(reason); },
  });
  driveHandshake(sockets[0]);
  await session.ready;

  // The fake service behaves like the real one: in push-to-talk mode it only
  // clears the buffer when the client commits, and it refuses a buffer that
  // grows past 30 s. In server_vad mode it ends the turn on its own.
  const update = parseSent(sockets[0])[0];
  const serverVad = update.session.turn_detection?.type === 'server_vad';
  const frameSamples = 320;              // 20 ms at 16 kHz
  let buffered = 0;                      // seconds the service is holding
  let committed = 0;
  for (let i = 0; i < 1600; i++) {       // 32 s of audio
    session.sendAudio(new Int16Array(frameSamples));
    buffered += frameSamples / 16000;
    if (serverVad && buffered - committed >= 2) {
      committed = buffered;
      sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed' }) });
      sockets[0].onmessage({
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          transcript: `第 ${committed} 秒。`,
        }),
      });
      continue;
    }
    if (!serverVad && buffered - committed >= 30) {
      sockets[0].onmessage({
        data: JSON.stringify({
          type: 'error',
          error: {
            code: 'InvalidRequest',
            message: 'Input audio buffer exceeded maximum duration (30s). Please commit or clear the buffer.',
          },
        }),
      });
      break;
    }
  }
  assert.ok(buffered > 30, 'the session must run past the 30 s mark');
  assert.deepStrictEqual(errors, [], 'the 30 s buffer error must not happen');
  assert.ok(results.length >= 10, 'the session must keep transcribing');
  assert.ok(
    !parseSent(sockets[0]).some((frame) => frame.type === 'input_audio_buffer.commit'),
    'the client must not own the turn',
  );
  assert.deepStrictEqual(ends, [], 'the session must stay open');
  session.close();
})));

pending.push(test('testConnection: resolves ok once session.updated arrives (green = model/key usable)', () => run(async () => {
  const result = await R.testConnection({ apiKey: 'k', model: FLASH });
  assert.deepStrictEqual(result, { ok: true, model: FLASH });
}, driveHandshake)));

(async () => {
  for (const promise of pending) await promise;
  console.log('\n' + passed + ' passed, ' + failed + ' failed (' + (passed + failed) + ' total)');
  process.exit(failed ? 1 : 0);
})();
