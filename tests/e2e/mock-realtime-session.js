'use strict';

/**
 * Installed in the real offscreen document before Live Stream starts, on the
 * Qwen Audio Realtime provider. Models the session protocol
 * (`/api-ws/v1/realtime`): session.created -> session.update -> server_vad
 * commits -> transcription.completed, keyed by item_id.
 *
 * The provider, the PCM capture and the audio graph stay real; only the
 * network edge is fake. server_vad is modelled from the audio the provider
 * actually sends: a frame with energy opens a speech episode, and a pause
 * longer than the silence_duration_ms the provider itself declared commits
 * the buffer. A client that never lets the audio go quiet never gets a
 * commit — which is the 30 s failure of #241 in miniature.
 */
function installMockRealtimeSession(options = {}) {
  if (globalThis.__asrE2ESessionMock) return globalThis.__asrE2ESessionMock;

  const finalText = String(options.finalText || 'session mock final');
  const vadThreshold = Number(options.vadThreshold ?? 0.005);
  const replyDelayMs = Number(options.replyDelayMs ?? 0);
  const state = {
    audioBytes: 0,
    audioFrames: 0,
    bufferedSeconds: 0,
    closed: 0,
    commits: 0,
    lastConfig: null,
    sessionUpdates: 0,
    sockets: 0,
    silenceTailFrames: 0,
    urls: [],
    episodes: [],
  };
  globalThis.__asrE2ESessionMock = state;

  function decodeInt16(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new Int16Array(bytes.buffer);
  }

  function frameRms(int16) {
    if (!int16.length) return 0;
    let sum = 0;
    for (let i = 0; i < int16.length; i += 1) sum += int16[i] * int16[i];
    return Math.sqrt(sum / int16.length) / 32768;
  }

  class MockRealtimeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    bufferedAmount = 0;
    speechOpen = false;
    quietMs = 0;
    silenceDurationMs = null;
    serverVad = false;
    onopen = null;
    onmessage = null;
    onerror = null;
    onclose = null;

    constructor(url) {
      this.url = String(url);
      this.readyState = MockRealtimeSocket.CONNECTING;
      state.sockets += 1;
      state.urls.push(this.url.replace(/api_key=[^&]*/i, 'api_key=<redacted>'));
      setTimeout(() => {
        if (this.readyState !== MockRealtimeSocket.CONNECTING) return;
        this.readyState = MockRealtimeSocket.OPEN;
        this.onopen?.({});
        this.#emit({ type: 'session.created', session: { id: 'sess_mock' } });
      }, 0);
    }

    send(data) {
      if (this.readyState !== MockRealtimeSocket.OPEN) return;
      if (typeof data !== 'string') return;
      let message;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (message?.type === 'session.update') {
        state.sessionUpdates += 1;
        state.lastConfig = message.session || {};
        this.silenceDurationMs = Number(message.session?.turn_detection?.silence_duration_ms ?? 800);
        this.serverVad = message.session?.turn_detection?.type === 'server_vad';
        setTimeout(() => this.#emit({
          type: 'session.updated',
          session: message.session,
        }), 0);
        return;
      }
      if (message?.type === 'input_audio_buffer.append') {
        const int16 = decodeInt16(message.audio);
        const rms = frameRms(int16);
        state.audioFrames += 1;
        state.audioBytes += int16.byteLength;
        if (message.event_id === 'silence_frame') state.silenceTailFrames += 1;
        state.bufferedSeconds += int16.length / 16000;
        // The service refuses an input buffer that passes 30 s without a
        // commit (#241). In server_vad the service commits by itself; in
        // push-to-talk only the client's commit clears the buffer, and this
        // client sends none.
        if (state.bufferedSeconds >= 30) {
          state.bufferErrors = (state.bufferErrors || 0) + 1;
          this.#emit({
            type: 'error',
            error: {
              code: 'InvalidRequest',
              message: 'Input audio buffer exceeded maximum duration (30s). Please commit or clear the buffer.',
            },
          });
          this.close();
          return;
        }
        if (this.serverVad && rms >= vadThreshold) {
          if (!this.speechOpen) {
            this.speechOpen = true;
            this.quietMs = 0;
            state.episodes.push({ startFrame: state.audioFrames, speechFrames: 0 });
          }
          state.episodes[state.episodes.length - 1].speechFrames += 1;
        } else {
          if (this.serverVad && this.speechOpen) this.quietMs += (int16.length / 16000) * 1000;
          const silenceDurationMs = Number(this.silenceDurationMs ?? 800);
          if (this.serverVad && this.speechOpen && this.quietMs >= silenceDurationMs) {
            this.#commit();
          }
        }
        return;
      }
      if (message?.type === 'input_audio_buffer.commit') {
        // server_vad: the service ignores client commits. Record it so the
        // suite can assert the client does not send any.
        state.clientCommits = (state.clientCommits || 0) + 1;
        // In push-to-talk a client commit is what clears the buffer.
        if (!this.serverVad) state.bufferedSeconds = 0;
        return;
      }
    }

    #commit() {
      this.speechOpen = false;
      this.quietMs = 0;
      state.bufferedSeconds = 0;
      state.commits += 1;
      const itemId = `item_${state.commits}`;
      const episode = state.episodes[state.episodes.length - 1];
      if (episode) episode.itemId = itemId;
      this.#emit({ type: 'input_audio_buffer.committed', item_id: itemId });
      setTimeout(() => {
        this.#emit({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: itemId,
          transcript: finalText,
        });
      }, replyDelayMs);
    }

    close() {
      if (this.readyState === MockRealtimeSocket.CLOSED) return;
      this.readyState = MockRealtimeSocket.CLOSED;
      state.closed += 1;
      setTimeout(() => {
        this.onclose?.({ wasClean: true, code: 1000, reason: '' });
      }, 0);
    }

    #emit(message) {
      if (this.readyState !== MockRealtimeSocket.OPEN) return;
      this.onmessage?.({ data: JSON.stringify(message) });
    }
  }

  globalThis.WebSocket = MockRealtimeSocket;
  return state;
}

module.exports = { installMockRealtimeSession };
