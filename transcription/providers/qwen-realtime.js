/**
 * Qwen-Audio Realtime provider (DashScope) — session-protocol WebSocket
 * (`/api-ws/v1/realtime`).
 *
 * This is a *different protocol family* from the run-task provider in qwen.js
 * (`/api-ws/v1/inference`): there the model travels in run-task.payload.model
 * and results arrive as result-generated; here the model travels in the URL
 * query, the client configures the session with session.update, and results
 * arrive as conversation.item.input_audio_transcription.* events.
 *
 * Models (session-protocol whitelist, see streamModels): the two versions of the
 * Qwen-Audio-3.1-Realtime family in the Bailian catalogue —
 * qwen-audio-3.1-realtime-flash (Realtime Flash) and qwen-audio-3.1-realtime-plus.
 *
 * Why a separate provider instead of a QwenProvider whitelist entry: the
 * run-task payload cannot address session-protocol models (the server answers
 * task-failed), so one provider id would make "provider + model" ambiguous.
 * The registry (providers/index.js) exposes both families under one list.
 *
 * Auth: a browser WebSocket cannot set headers, so the API key travels in the
 * URL query (`api_key`). As with qwen.js this is an undocumented compatibility
 * behaviour and may stop working; the workspace-specific domain
 * ({WorkspaceId}.cn-beijing.maas.aliyuncs.com) already rejects it, so the
 * preset regions only offer the public domains (use Custom for anything else).
 *
 * Turn detection: the session runs in **server_vad** mode. The service splits
 * utterances itself and streams transcription deltas from the first syllable
 * of speech, which is what dictation and subtitles need. Push-to-talk
 * (`turn_detection: null`) is the alternative, but it makes the client
 * responsible for committing the buffer; since this provider only committed
 * when the user pressed Stop, the service rejected any utterance longer than
 * 30 s with "Input audio buffer exceeded maximum duration". In server_vad
 * mode `input_audio_buffer.commit` is ignored, so the client cannot force the
 * tail of an utterance out. stop() therefore appends a short run of silence
 * — the service commits an utterance only after it has seen
 * silence_duration_ms of trailing silence, and the microphone is already
 * closed by then — and waits for the final transcript to arrive.
 *
 * The service also answers every utterance with a reply of its own, and the
 * final transcript is delivered only after that reply is done. `modalities`
 * is ["text"], so nothing is synthesised, but the reply is still generated.
 */

class QwenRealtimeProvider extends BaseProvider {
  static id = 'qwen-realtime';
  static name = 'Qwen Audio Realtime (DashScope)';
  static hasEndpoint = true;
  static supportsStreaming = true;

  static regions = [
    { id: 'cn-beijing',     label: 'Beijing (\u534e\u53172)',  endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime' },
    { id: 'ap-southeast-1', label: 'Singapore (\u65b0\u52a0\u5761)', endpoint: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/realtime' },
    { id: 'custom',         label: 'Custom',          endpoint: '' },
  ];

  static streamModels = [
    'qwen-audio-3.1-realtime-flash',
    'qwen-audio-3.1-realtime-plus',
  ];

  static defaultStreamModel = 'qwen-audio-3.1-realtime-flash';

  static modelOptions = [
    { model: 'qwen-audio-3.1-realtime-flash', label: 'Qwen-Audio 3.1 Realtime Flash (16k)' },
    { model: 'qwen-audio-3.1-realtime-plus', label: 'Qwen-Audio 3.1 Realtime Plus (16k)' },
    { model: '', label: 'Custom\u2026' },
  ];

  // Every session-protocol model accepts 16 kHz PCM; no per-model exceptions.
  static sampleRates = {};

  // Stop budget. Audio capture stops before stop() runs, so the client has to
  // supply the trailing silence the service's VAD needs before it commits the
  // last utterance. The tail must outlast `silenceDurationMs`, otherwise the
  // service never commits.
  static silenceDurationMs = 800;   // silence_duration_ms sent in session.update
  static silenceTailMs = 1200;
  static stopTimeoutMs = 4000;   // hard budget for the final transcript
  static stopIdleGraceMs = 900;  // quiet time that proves nothing is pending

  static getDefaultStreamEndpoint() {
    return 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime';
  }

  static createStreamSession({ apiKey, model, endpoint, onResult, onError, onComplete, onEnd, onEvent }) {
    if (!apiKey) throw globalThis.createError(globalThis.Errors.NO_API_KEY);

    function track(ev, detail) {
      if (onEvent) {
        try { onEvent({ ev, ...detail }); } catch { /* telemetry must not affect the protocol */ }
      }
    }

    const streamModel = model || this.defaultStreamModel;
    const maxBufferedBytes = this.maxBufferedBytes;
    if (!this.isStreamModel(streamModel)) {
      throw globalThis.createError(
        globalThis.Errors.UNKNOWN,
        `"${streamModel}" is not usable with the session (/api-ws/v1/realtime) protocol. ` +
          `Supported here: ${this.streamModels.join(', ')}. ` +
          'Run-task models (e.g. qwen-audio-3.1-asr-flash-streaming) need the Qwen provider.',
      );
    }

    if (endpoint === '') {
      throw globalThis.createError(
        globalThis.Errors.NO_ENDPOINT,
        'Custom region requires an endpoint URL (e.g. ' +
          `wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime or ${this.getDefaultStreamEndpoint()}).`,
      );
    }

    const base = endpoint || this.getDefaultStreamEndpoint();
    if (!/^wss:\/\//i.test(base)) {
      const redacted = globalThis.Format?.endpointForTelemetry?.(base);
      throw globalThis.createError(
        globalThis.Errors.UNKNOWN,
        `"${redacted}" is not a WebSocket URL; streaming requires wss:// (e.g. ${this.getDefaultStreamEndpoint()})`,
      );
    }

    const url = new URL(base);
    url.searchParams.set('model', streamModel);
    url.searchParams.set('api_key', apiKey);
    const wsUrl = url.toString();

    const socket = new WebSocket(wsUrl);

    let started = false;
    let readySettled = false;
    let finishedSettled = false;
    let closeRequested = false;
    let stopRequested = false;
    let resolveReady;
    let rejectReady;
    let resolveFinished;

    // Stop bookkeeping. The service commits an utterance when its VAD sees
    // silence and answers it a moment later with a transcript or a failure.
    // `outstanding` holds the item_ids the service has committed but not yet
    // answered, so stop() can tell "nothing is outstanding" from "the last
    // transcript is still on its way". Keying on item_id makes the set
    // insensitive to the order of committed / completed and to a repeated
    // committed, which a plain counter is not.
    const outstanding = new Set();
    let speechSeen = false;  // the service reported speech for the open episode
    let lastEventAt = Date.now();
    let stopPromise = null;
    let tailTruncated = false;  // the silence tail could not be sent in full
    let tailReported = false;   // the user was told the last utterance is lost

    const sampleRate = this.sampleRateFor(streamModel) || this.defaultSampleRate;

    const ready = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    ready.catch(() => {});
    const finished = new Promise((resolve) => {
      resolveFinished = resolve;
    });

    const readyTimer = setTimeout(() => {
      track('ready-timeout', { model: streamModel });
      fail(new Error('Timed out waiting for session.updated (check model / API key)'));
    }, 10000);

    function markStarted() {
      if (readySettled) return;
      readySettled = true;
      started = true;
      clearTimeout(readyTimer);
      resolveReady();
      track('session-updated', { model: streamModel });
    }

    function fail(error) {
      if (finishedSettled) return;
      finishedSettled = true;
      clearTimeout(readyTimer);
      if (!readySettled) {
        readySettled = true;
        rejectReady(error);
      }
      resolveFinished();
      track('session-end', { started, message: error ? error.message : null });
      if (error) onError?.(error);
      onEnd?.('error');
    }

    function finishRequestedClose() {
      if (finishedSettled) return;
      finishedSettled = true;
      clearTimeout(readyTimer);
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error('Stream session closed before session.updated'));
      }
      resolveFinished();
      track('session-end', { started, message: null, closeRequested: true });
      onEnd?.('closed');
    }

    socket.onopen = () => {
      track('ws-open', {});
    };

    socket.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      lastEventAt = Date.now();
      const type = message?.type || '';
      switch (type) {
        case 'session.created':
          socket.send(JSON.stringify({
            event_id: 'configure',
            type: 'session.update',
            session: {
              modalities: ['text'],
              input_audio_format: 'pcm16',
              // server_vad: the service detects speech start and end, commits
              // the buffer itself and streams transcription deltas while the
              // user is still talking. The values are the ones the service
              // documents for this mode.
              turn_detection: {
                type: 'server_vad',
                threshold: 0.5,
                silence_duration_ms: QwenRealtimeProvider.silenceDurationMs,
              },
              input_audio_transcription: { model: 'fun-asr' },
            },
          }));
          track('session-update-sent', { model: streamModel });
          break;
        case 'session.updated':
          markStarted();
          break;
        case 'conversation.item.input_audio_transcription.delta': {
          // Models differ here: the Flash variants fill `text` (confirmed) and keep
          // `stash` (unconfirmed) separate, while Realtime-Plus leaves `text` empty
          // and streams everything through `stash`. Never concatenate both (that
          // duplicates text); fall back to stash only when text is empty so the Plus
          // model still shows live subtitles.
          const text = (message?.text || message?.stash || '').trim();
          if (!text) return;
          track('result', { sentenceEnd: false, len: text.length, fromStash: !message?.text });
          onResult?.({ text, sentenceEnd: false, sentenceId: message?.item_id || null });
          break;
        }
        case 'input_audio_buffer.speech_started':
          // The service has opened an utterance. It commits on the silence
          // that follows and delivers the transcript a moment later.
          speechSeen = true;
          break;
        case 'input_audio_buffer.committed':
          if (message?.item_id) outstanding.add(message.item_id);
          speechSeen = false;
          break;
        case 'conversation.item.input_audio_transcription.completed': {
          // The transcript is the service's answer for this utterance whether
          // or not it recognised anything, so the item is settled first.
          outstanding.delete(message?.item_id);
          if (stopRequested && stopSatisfied()) settleStop();
          const text = (message?.transcript || '').trim();
          if (!text) return;
          track('result', { sentenceEnd: true, len: text.length });
          onResult?.({ text, sentenceEnd: true, sentenceId: message?.item_id || null });
          break;
        }
        case 'conversation.item.input_audio_transcription.failed': {
          // A failed transcription is also a final answer for the utterance.
          // Settle it, or stop() waits out its whole budget for a transcript
          // that is never coming; and tell the user, since the text is lost.
          outstanding.delete(message?.item_id);
          const detail = message?.error || {};
          const reason = detail.message || detail.code || 'transcription_failed';
          track('transcription-failed', { item_id: message?.item_id || null, reason });
          const error = globalThis.createError(
            globalThis.Errors.API_ERROR,
            `The service could not transcribe part of the audio (${reason}). That text is not in the result.`,
          );
          onError?.(error);
          if (stopRequested && stopSatisfied()) settleStop();
          break;
        }
        case 'error': {
          const detail = message?.error || {};
          const quotaCode = detail.code === 'AllocationQuota.FreeTierOnly';
          track('server-error', { message: detail.message || detail.code || 'Realtime session error', errorCode: detail.code });
          fail(globalThis.createError(
            quotaCode ? globalThis.Errors.FREE_QUOTA_EXHAUSTED : globalThis.Errors.API_ERROR,
            detail.message || detail.code || 'Realtime session error',
          ));
          break;
        }
        default:
          break;
      }
    };

    function handshakeError() {
      return new Error(
        'WebSocket handshake failed before session.updated \u2014 usually an invalid API key, ' +
          'an API key from a different region, or a model not activated for this account. ' +
          'Check the API Key and the Endpoint region (Beijing / Singapore / other).',
      );
    }

    socket.onerror = () => {
      track('ws-error', { finishedSettled, started, closeRequested, stopRequested });
      if (closeRequested || stopRequested) return;
      if (!finishedSettled) {
        fail(started
          ? globalThis.createError(
            globalThis.Errors.NETWORK,
            'WebSocket connection lost after session.updated. Check your network and retry.',
          )
          : handshakeError());
      }
    };

    socket.onclose = (event) => {
      if (closeRequested || stopRequested) {
        finishRequestedClose();
        return;
      }
      if (!finishedSettled) {
        const reason = event?.reason || '';
        track('ws-close', { wasClean: !!event?.wasClean, code: event?.code, reason, started });
        fail(started
          ? globalThis.createError(
            globalThis.Errors.NETWORK,
            'WebSocket connection closed after session.updated. Check your network and retry.',
          )
          : handshakeError());
      }
    };

    let lastBackpressureAt = 0;

    function safeClose() {
      try {
        socket.close();
      } catch {
        // Already CLOSED/CLOSING in some implementations; teardown is best effort.
      }
    }

    // True when the service has nothing left to deliver: every committed
    // utterance has been answered and no speech episode is open.
    function stopSatisfied() {
      return outstanding.size === 0 && !speechSeen;
    }

    // Ends a session that stop() is waiting on. The session protocol does not
    // close the socket by itself (unlike run-task's task-finished), so the
    // final answer of the last utterance is the signal that nothing else will
    // arrive; closing here is what keeps stop() from sitting on its budget.
    function settleStop() {
      finishRequestedClose();
      safeClose();
    }

    // Audio capture stops before stop() runs, so the trailing silence the
    // service needs before it commits the last utterance has to come from
    // here. Without it the last words never reach a transcript.
    function appendSilenceTail() {
      const frameSamples = Math.max(1, Math.round((sampleRate / 1000) * 20));
      const frames = Math.max(
        1,
        Math.ceil(((QwenRealtimeProvider.silenceTailMs / 1000) * sampleRate) / frameSamples),
      );
      const silent = new Int16Array(frameSamples);
      // The tail is only useful if it is long enough to trigger the commit. A
      // partial tail is worse than none: it costs the wait and still loses the
      // last utterance. Send it whole or not at all, and say which happened.
      const buffered = Number(socket.bufferedAmount) || 0;
      const tailBytes = frames * silent.byteLength;
      tailTruncated = maxBufferedBytes > 0 && buffered + tailBytes > maxBufferedBytes;
      if (tailTruncated) {
        track('silence-tail-skipped', { bufferedBytes: buffered, tailBytes, limit: maxBufferedBytes });
        return;
      }
      for (let i = 0; i < frames; i++) {
        socket.send(JSON.stringify({
          event_id: 'silence_frame',
          type: 'input_audio_buffer.append',
          audio: arrayBufferToBase64(silent),
        }));
      }
      track('silence-tail-sent', { frames, sampleRate, frameSamples });
    }

    async function stopSession() {
      stopRequested = true;
      if (started && socket.readyState === WebSocket.OPEN) {
        // server_vad ignores input_audio_buffer.commit, so the trailing
        // silence is the only way to make the service commit the last
        // utterance and hand back its final transcript.
        appendSilenceTail();
        if (tailTruncated && speechSeen) {
          // The service is holding an utterance it will never commit, because
          // the silence that would end it could not be sent.
          reportLostTail('audio was still queued when Stop was pressed');
        }
      } else {
        safeClose();
      }
      track('stop-sent', { started, socketState: socket.readyState, outstanding: outstanding.size, speechSeen, tailTruncated });
      let idleTimer = null;
      let hardTimer = null;
      const winner = await Promise.race([
        finished.then(() => 'finished'),
        // Nothing outstanding and the service has gone quiet: the session
        // had nothing to finalise, so there is no reason to wait.
        new Promise((resolve) => {
          const poll = () => {
            const quiet = Date.now() - lastEventAt >= QwenRealtimeProvider.stopIdleGraceMs;
            if (stopSatisfied() && quiet) {
              resolve('idle');
              return;
            }
            idleTimer = setTimeout(poll, 150);
          };
          idleTimer = setTimeout(poll, 150);
        }),
        new Promise((resolve) => {
          hardTimer = setTimeout(() => resolve('timeout'), QwenRealtimeProvider.stopTimeoutMs);
        }),
      ]);
      clearTimeout(idleTimer);
      clearTimeout(hardTimer);
      track('stop-done', { winner });
      if (winner === 'timeout') {
        // The service never answered everything it committed. Say so, so the
        // user knows the result may be missing its end.
        reportLostTail('the service did not return the last transcript in time');
      }
      // A session that ends without a final answer leaves onEnd unset and the
      // offscreen teardown waiting forever. Close explicitly: onclose runs
      // finishRequestedClose() and emits onEnd.
      if (!finishedSettled) safeClose();
    }

    // The last utterance did not make it into the result. Reported through
    // onError, the channel the host already shows as a stream error; the
    // session itself is not failed, because everything before it is valid.
    function reportLostTail(why) {
      if (tailReported) return;
      tailReported = true;
      track('tail-lost', { why });
      onError?.(globalThis.createError(
        globalThis.Errors.API_ERROR,
        `The last thing you said may be missing: ${why}.`,
      ));
    }

    return {
      ready,
      sendAudio(int16Data) {
        if (!started || socket.readyState !== WebSocket.OPEN) return false;
        if (!(int16Data instanceof Int16Array)) return false;
        const buffered = Number(socket.bufferedAmount) || 0;
        if (maxBufferedBytes > 0 && buffered + int16Data.byteLength > maxBufferedBytes) {
          const now = Date.now();
          if (now - lastBackpressureAt >= 5000) {
            lastBackpressureAt = now;
            track('audio-backpressure', { bufferedBytes: buffered, limit: maxBufferedBytes });
          }
          return false;
        }
        socket.send(JSON.stringify({
          event_id: 'audio_frame',
          type: 'input_audio_buffer.append',
          audio: arrayBufferToBase64(int16Data),
        }));
        return true;
      },
      async stop() {
        if (finishedSettled) return;
        // Idempotent: a second stop must not append a second silence tail
        // nor wait a second time.
        if (!stopPromise) stopPromise = stopSession();
        return stopPromise;
      },
      close() {
        track('ws-close-requested', { finishedSettled, socketState: socket.readyState });
        closeRequested = true;
        safeClose();
      },
    };
  }

  static async testConnection({ apiKey, model, endpoint }) {
    const streamModel = model || this.defaultStreamModel;
    let session;
    let failure;
    try {
      session = this.createStreamSession({
        apiKey,
        model: streamModel,
        endpoint,
        onError(error) { failure = error; },
      });
      await session.ready;
      if (failure) return { ok: false, code: failure.code, error: failure.message };
      await session.stop();
      return { ok: true, model: streamModel };
    } catch (error) {
      return { ok: false, code: error?.code, error: error?.message || String(error) };
    } finally {
      session?.close();
    }
  }
}

function arrayBufferToBase64(int16Data) {
  const bytes = new Uint8Array(int16Data.buffer, int16Data.byteOffset, int16Data.byteLength);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

QwenRealtimeProvider.maxBufferedBytes = 128 * 1024;

globalThis.QwenRealtimeProvider = QwenRealtimeProvider;
