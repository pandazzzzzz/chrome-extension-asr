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
 * qwen-dvyzn-7.7-wzchfdue-ygcux (Realtime Flash) and qwen-audio-3.1-realtime-plus.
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
    'qwen-dvyzn-7.7-wzchfdue-ygcux',
    'qwen-audio-3.1-realtime-plus',
  ];

  static defaultStreamModel = 'qwen-dvyzn-7.7-wzchfdue-ygcux';

  static modelOptions = [
    { model: 'qwen-dvyzn-7.7-wzchfdue-ygcux', label: 'Qwen-Audio 3.1 Realtime Flash (16k)' },
    { model: 'qwen-audio-3.1-realtime-plus', label: 'Qwen-Audio 3.1 Realtime Plus (16k)' },
    { model: '', label: 'Custom\u2026' },
  ];

  // Every session-protocol model accepts 16 kHz PCM; no per-model exceptions.
  static sampleRates = {};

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
      const type = message?.type || '';
      switch (type) {
        case 'session.created':
          socket.send(JSON.stringify({
            event_id: 'configure',
            type: 'session.update',
            session: {
              modalities: ['text'],
              input_audio_format: 'pcm16',
              turn_detection: null,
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
        case 'conversation.item.input_audio_transcription.completed': {
          const text = (message?.transcript || '').trim();
          if (!text) return;
          track('result', { sentenceEnd: true, len: text.length });
          onResult?.({ text, sentenceEnd: true, sentenceId: message?.item_id || null });
          // After a commit the completed event is the final answer. Ending here
          // (instead of waiting for the socket to close, which the session
          // protocol never does) keeps stop() from sitting on its 5s fallback.
          if (stopRequested) {
            finishRequestedClose();
            safeClose();
          }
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
        stopRequested = true;
        if (started && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ event_id: 'commit', type: 'input_audio_buffer.commit' }));
        } else {
          socket.close();
        }
        track('stop-sent', { started, socketState: socket.readyState });
        let timer = null;
        const winner = await Promise.race([
          finished.then(() => { if (timer) clearTimeout(timer); return 'finished'; }),
          new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 5000); }),
        ]);
        track('stop-done', { winner });
        // The session protocol does not close the socket by itself after a commit
        // (unlike run-task's task-finished), so a completed transcription would
        // otherwise leave onEnd unset and the offscreen teardown waiting forever.
        // Close explicitly: onclose runs finishRequestedClose() and emits onEnd.
        if (winner === 'timeout' && !finishedSettled) safeClose();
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
