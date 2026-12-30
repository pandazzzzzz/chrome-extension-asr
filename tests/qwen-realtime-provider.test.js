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

function driveHandshake(socket) {
  socket.onopen();
  socket.onmessage({ data: JSON.stringify({ type: 'session.created' }) });
  socket.onmessage({ data: JSON.stringify({ type: 'session.updated' }) });
}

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
  // otherwise the last utterance is never committed. Compare against the
  // value actually sent in session.update, not against the provider's own
  // constant, so the check fails when the two drift apart.
  const sentSilenceMs = parseSent(sockets[0]).find((f) => f.type === 'session.update').session.turn_detection.silence_duration_ms;
  const tailMs = (tail.length * 640) / 2 / 16;
  assert.ok(tailMs >= sentSilenceMs, 'the tail must cover silence_duration_ms');
  sockets[0].onclose({ wasClean: true, code: 1000, reason: '' });
  await stopPromise;
  assert.deepStrictEqual(ends, ['closed']);
  session.close();
})));

// Drives the service's answer on a later macrotask, the way a real socket
// does. A provider that closes the socket inside stop() must miss it.
function answerLater(socket, events, delayMs = 20) {
  return new Promise((resolve) => {
    setTimeout(() => {
      for (const event of events) socket.onmessage({ data: JSON.stringify(event) });
      resolve();
    }, delayMs);
  });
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
  // The user is still talking: the service has opened an utterance but has
  // not committed it yet, so its transcript is still to come.
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  const stopPromise = session.stop();
  assert.ok(!sockets[0].closeCalled, 'stop must not close before the transcript arrives');
  await answerLater(sockets[0], [
    { type: 'input_audio_buffer.committed', item_id: 'item_1' },
    {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: '今天天气很好。',
    },
  ]);
  await stopPromise;
  assert.deepStrictEqual(
    results.at(-1),
    { text: '今天天气很好。', sentenceEnd: true, sentenceId: 'item_1' },
    'the final transcript must survive the stop',
  );
  assert.deepStrictEqual(ends, ['closed']);
  assert.strictEqual(sockets[0].closeCalled, true, 'stop must close the socket');
})));

pending.push(test('stop(): waits for every transcript of a backlog, in whatever order the events arrive', () => run(async (sockets) => {
  const results = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd() {},
    onResult(result) { results.push(result); },
  });
  driveHandshake(sockets[0]);
  await session.ready;
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_1' }) });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_2' }) });
  // A repeated committed, and the answer to item_2 before the answer to
  // item_1: neither may change what stop() waits for.
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_2' }) });
  const stopPromise = session.stop();
  await answerLater(sockets[0], [{
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'item_2',
    transcript: '第二句。',
  }]);
  assert.ok(!sockets[0].closeCalled, 'item_1 is still outstanding');
  await answerLater(sockets[0], [{
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'item_1',
    transcript: '第一句。',
  }]);
  await stopPromise;
  assert.deepStrictEqual(results.map((r) => r.text), ['第二句。', '第一句。']);
  assert.strictEqual(sockets[0].closeCalled, true);
})));

pending.push(test('stop(): an empty transcript settles its utterance instead of stalling the stop', () => run(async (sockets) => {
  const ends = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd(reason) { ends.push(reason); },
    onResult() {},
  });
  driveHandshake(sockets[0]);
  await session.ready;
  // A noise burst the service commits but recognises as nothing.
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_1' }) });
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: '',
    }),
  });
  const started = Date.now();
  await session.stop();
  const elapsed = Date.now() - started;
  assert.ok(elapsed < R.stopTimeoutMs, 'an answered utterance must not cost the whole stop budget');
  assert.deepStrictEqual(ends, ['closed']);
})));

pending.push(test('a failed transcription is reported and does not stall the stop', () => run(async (sockets) => {
  const errors = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd() {},
    onResult() {},
    onError(error) { errors.push(error); },
  });
  driveHandshake(sockets[0]);
  await session.ready;
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_1' }) });
  sockets[0].onmessage({
    data: JSON.stringify({
      type: 'conversation.item.input_audio_transcription.failed',
      item_id: 'item_1',
      error: { type: 'transcription_error', code: 'transcription_failed', message: 'audio too long' },
    }),
  });
  assert.strictEqual(errors.length, 1, 'the failure must reach the user');
  assert.match(errors[0].message, /audio too long/);
  const started = Date.now();
  await session.stop();
  assert.ok(Date.now() - started < R.stopTimeoutMs, 'a failed utterance must not cost the whole stop budget');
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

pending.push(test('stop(): does not close while an open utterance has not been committed yet', () => run(async (sockets) => {
  const results = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd() {},
    onResult(result) { results.push(result); },
  });
  driveHandshake(sockets[0]);
  await session.ready;
  // The service reported speech, then went quiet for longer than the idle
  // grace before Stop: the utterance is still open and its commit is still
  // to come once the silence tail arrives.
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  await new Promise((resolve) => setTimeout(resolve, R.stopIdleGraceMs + 300));
  const stopPromise = session.stop();
  await new Promise((resolve) => setTimeout(resolve, R.stopIdleGraceMs + 300));
  assert.ok(!sockets[0].closeCalled, 'an open utterance must hold the stop');
  await answerLater(sockets[0], [
    { type: 'input_audio_buffer.committed', item_id: 'item_1' },
    {
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: '最后一句。',
    },
  ]);
  await stopPromise;
  assert.deepStrictEqual(results.map((r) => r.text), ['最后一句。']);
})));

pending.push(test('stop(): the final transcript ends the wait promptly instead of idling out the grace', () => run(async (sockets) => {
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd() {},
    onResult() {},
  });
  driveHandshake(sockets[0]);
  await session.ready;
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_1' }) });
  const stopPromise = session.stop();
  await answerLater(sockets[0], [{
    type: 'conversation.item.input_audio_transcription.completed',
    item_id: 'item_1',
    transcript: '完成。',
  }], 20);
  const started = Date.now();
  await stopPromise;
  assert.ok(
    Date.now() - started < R.stopIdleGraceMs,
    'the answer itself must end the stop, not the idle grace after it',
  );
})));

pending.push(test('stop(): reports a lost last utterance when the silence tail cannot be sent', () => run(async (sockets) => {
  const errors = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd() {},
    onResult() {},
    onError(error) { errors.push(error); },
  });
  driveHandshake(sockets[0]);
  await session.ready;
  // Audio is already queued up to the backpressure cap, so the tail cannot
  // be sent whole and the service will never commit the open utterance.
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) });
  sockets[0].bufferedAmount = R.maxBufferedBytes;
  const stopPromise = session.stop();
  const tail = parseSent(sockets[0]).filter((frame) => frame.event_id === 'silence_frame');
  assert.strictEqual(tail.length, 0, 'a tail too short to work must not be sent at all');
  assert.strictEqual(errors.length, 1, 'the user must be told the last utterance is lost');
  assert.match(errors[0].message, /missing/);
  await stopPromise;
})));

pending.push(test('stop(): reports a lost last utterance when the service never answers', () => run(async (sockets) => {
  const errors = [];
  const session = R.createStreamSession({
    apiKey: 'k', model: FLASH,
    onEnd() {},
    onResult() {},
    onError(error) { errors.push(error); },
  });
  driveHandshake(sockets[0]);
  await session.ready;
  sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_1' }) });
  // The suite starts every case at once, so a test must not change the
  // shared stop budget. Wait out the real one.
  await session.stop();
  assert.strictEqual(errors.length, 1, 'a transcript that never arrives must be reported');
  assert.match(errors[0].message, /missing/);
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

  // A model of the service's input buffer. It reacts to the frames that
  // reach it: appended audio grows the buffer and a buffer that passes 30 s
  // is refused. Whether the service ends a turn by itself is a property of
  // the session mode it was given, so that is the one thing read back from
  // session.update; everything else is driven by the audio.
  const serverVad = parseSent(sockets[0]).find((f) => f.type === 'session.update')
    .session.turn_detection?.type === 'server_vad';
  const frameSamples = 320;              // 20 ms at 16 kHz
  let buffered = 0;                      // seconds of audio the service holds
  let turn = 0;
  let clientCommitted = false;
  for (let i = 0; i < 1600; i++) {       // 32 s of audio
    const delivered = session.sendAudio(new Int16Array(frameSamples));
    if (!delivered) continue;
    buffered += frameSamples / 16000;
    clientCommitted = clientCommitted
      || parseSent(sockets[0]).some((frame) => frame.type === 'input_audio_buffer.commit');
    // In server_vad the service ends a turn after about 2 s of speech and
    // its own commit is what clears the buffer. In push-to-talk it never
    // commits on its own; only the client's commit clears the buffer.
    if (serverVad && buffered >= 2) {
      buffered = 0;
      turn += 1;
      sockets[0].onmessage({ data: JSON.stringify({ type: 'input_audio_buffer.committed', item_id: 'item_' + turn }) });
      sockets[0].onmessage({
        data: JSON.stringify({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: 'item_' + turn,
          transcript: '第 ' + turn + ' 句。',
        }),
      });
      continue;
    }
    if (clientCommitted) buffered = 0;
    if (buffered >= 30) {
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
  assert.ok(buffered < 30 || errors.length === 0, 'the session must run past the 30 s mark');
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
