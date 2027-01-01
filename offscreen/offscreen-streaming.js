// Offscreen document — Live Stream 会话宿主。
//
// 为什么在这里：MV3 的 popup/sidepanel 随焦点/关闭销毁，而麦克风 PCM 采集与
// WebSocket 必须活到用户主动停止；service worker 没有 DOM/AudioContext。
// offscreen 文档由 background 创建并协调（与标签页录音共享同一份单例文档），
// 因此流式会话可以跨越 popup 的整个生命周期。
//
// 协议（见 messaging/messages.js）：
//   background → offscreen  STREAM_START  { apiKey, providerId, model, endpoint,
//                                           subtitles, targetTabId, audioInput }
//                           STREAM_STOP   {}
//                           STREAM_SET_SUBTITLES { subtitles }
//   offscreen → background  STREAM_ENDED  { reason }         会话已自行收尾（远端终止）
//   offscreen → 扩展页      STREAM_UPDATE  { kind, ... }      target:'ui' 单向广播
//
// 文本真相源在本模块（finalText/partialText）：popup 只是镜像。provider 契约
// （createStreamSession / createPcmCapture / openMicrophone）与 popup 时代完全一致。
(() => {
  const MESSAGES = globalThis.MESSAGES;
  const TARGETS = globalThis.TARGETS;
  const Errors = globalThis.Errors;

  // 与 popup 时代的 STREAM.frameSize 一致（16kHz = 16ms/帧，调优常量，勿改）。
  const FRAME_SIZE = 256;
  // History is an enhancement, not a prerequisite for a successful stop. Bound
  // the background round trip so a stuck IndexedDB transaction cannot keep the
  // offscreen document from answering STOP (background times out at 15s).
  const HISTORY_WRITE_TIMEOUT_MS = 3000;

  let session = null; // 会话真身：null = 空闲
  let streamSeq = 0;  // 每次自增，跨会话竞态防护（延迟回调归属判断）
  let starting = false; // START 占用麦克风期间的并发防护
  let startingPromise = null; // Stop 需要等待启动协程完成清理
  let startCancelRequested = false; // 启动期间收到 Stop
  let ending = null;  // 收尾去重：graceful stop 期间 onEnd 可能重入
  let endingSession = null; // provider.stop() 期间的最后结果仍属当前会话

  function broadcastUpdate(kind, extra) {
    chrome.runtime.sendMessage({
      type: MESSAGES.STREAM_UPDATE,
      payload: { kind, ...extra },
      target: TARGETS.UI,
    }).catch(() => {});
  }

  // 诊断事件：统一 schema { ev, at, src, streamSeq?, ...detail }——at/src 让
  // 跨上下文时间线可排序、来源可辨；streamSeq 关联同一会话的全部事件
  // （新旧会话交错时据此分拣）。target:'debug' 由 background 中转诊断页。
  function debugEvt(ev, data) {
    const seq = session ? { streamSeq: session.streamSeq } : {};
    chrome.runtime.sendMessage({
      type: MESSAGES.DEBUG_EVT,
      payload: { ev, at: Date.now(), src: 'offscreen', ...seq, ...data },
      target: TARGETS.DEBUG,
    }).catch(() => {});
  }

  // 把最终文本写历史 + 收字幕浮层。历史写入已迁到常驻上下文（本模块），
  // popup 关闭不再丢历史 —— 这正是迁移要修的问题。
  async function finalizeSession(reason, endedSession = session) {
    if (!endedSession || endedSession.finalSaved) return;
    endedSession.finalSaved = true;
    // 服务端最后一句可能没有 sentence_end 标记，收尾前并入
    if (endedSession.partialText) {
      endedSession.finalText = `${endedSession.finalText} ${endedSession.partialText}`.trim();
      endedSession.partialText = '';
    }
    const finalText = endedSession.finalText.trim();
    debugEvt(reason === 'remote' ? 'stream-pagehide-like-end' : 'stream-finalized', {
      len: finalText.length,
      reason,
      droppedFrames: endedSession.droppedFrames || 0,
    });
    if (finalText) {
      broadcastUpdate('final-text', { text: finalText });
      const reportHistoryError = (detail) => {
        const message = typeof detail === 'string'
          ? detail
          : (detail?.message || detail?.code || 'history write failed');
          endedSession.historyError = message;
        debugEvt('history-error', { message });
        broadcastUpdate('status', {
          text: 'Transcript finished, but saving it to history failed.',
          type: 'error',
        });
      };
      try {
        const result = await globalThis.withTimeout(
          chrome.runtime.sendMessage({
            type: MESSAGES.HISTORY_ADD,
          payload: { text: finalText, provider: endedSession.providerId, model: endedSession.model },
            target: TARGETS.BACKGROUND,
          }),
          HISTORY_WRITE_TIMEOUT_MS,
          'HISTORY_ADD',
        );
        // background 的 IndexedDB 失败是 { ok:false }，不是 reject —— 必须
        // 显式检查，否则转录成功但历史静默丢失（issue #143）。
        if (result && result.ok === false) reportHistoryError(result.error);
      } catch (e) {
        reportHistoryError(e);
      }
      if (endedSession.subtitles) {
        // done=true 让浮层自动淡出；失败只打点（chrome:// 页等本就无浮层）
        chrome.runtime.sendMessage({
          type: MESSAGES.SUBTITLE_SHOW,
          payload: { text: finalText, done: true, tabId: endedSession.targetTabId },
          target: TARGETS.BACKGROUND,
        }).catch(() => {});
      }
    }
  }

  async function drainSession(endedSession = session) {
    if (!endedSession) return;
    const s = endedSession;
    stopPcmStats();
    try {
      s.capture?.stop();
    } catch {
      /* ignore */
    }
    // 先停采音，再等服务端确认 finish-task；会话仍保持 current，收尾前到达的
    // 最后一句才能进入 finalText / history。provider 自身有 5s 超时，这里再加
    // 一层总预算，防第三方实现永不 settle。
    if (typeof s.wsSession?.stop === 'function') {
      try {
        await globalThis.withTimeout(
          Promise.resolve().then(() => s.wsSession.stop()),
          6000,
          'stream provider stop',
        );
      } catch (e) {
        debugEvt('ws-stop-error', { message: e?.message || String(e) });
      }
    }
  }

  async function teardownSession(endedSession = session) {
    if (!endedSession) return;
    const s = endedSession;
    try {
      s.wsSession?.close();
    } catch {
      /* ignore */
    }
    try {
      s.capture?.stop?.();
    } catch {
      /* ignore */
    }
    s.micTrackListeners?.forEach(({ track, listener }) => {
      track.removeEventListener?.('ended', listener);
    });
    s.stream?.getTracks().forEach((t) => t.stop());
    if (s.context) await s.context.close().catch(() => {});
  }

  // 每收到一帧 PCM：重采样到目标采样率 → Int16 → WebSocket（服务端负责分段）
  function onStreamFrame(frame) {
    const s = session;
    if (!s || !s.wsSession || !s.context || !s.targetSampleRate) return;
    const resampled = s.resampler
      ? s.resampler.process(frame)
      : globalThis.resampleFloat32(frame, s.context.sampleRate, s.targetSampleRate);
    const int16 = globalThis.floatToInt16(resampled);
    if (s.wsSession.sendAudio(int16) === false) {
      s.droppedFrames = (s.droppedFrames || 0) + 1;
      const now = Date.now();
      if (!s.backpressureWarned || now - (s.lastBackpressureNotice || 0) >= 5000) {
        s.backpressureWarned = true;
        s.lastBackpressureNotice = now;
        broadcastUpdate('status', {
          text: 'Stream is behind — audio frames are being dropped.',
          type: 'error',
        });
      }
    } else if (s.backpressureWarned) {
      s.backpressureWarned = false;
      broadcastUpdate('status', { text: 'Stream is back in sync.', type: 'success' });
    }
  }

  function onStreamResult({ text, sentenceEnd }) {
    const s = session || endingSession;
    if (!s) return;
    const reset = !s.textUpdateSent;
    if (sentenceEnd) {
      s.finalText = `${s.finalText} ${text}`.trim();
      s.partialText = '';
    } else {
      s.partialText = text;
    }
    s.textUpdateSent = true;
    const update = {
      finalDelta: sentenceEnd ? text : '',
      partial: s.partialText,
      reset,
    };
    broadcastUpdate('text', update);
    if (s.subtitles && (update.finalDelta || update.partial)) {
      chrome.runtime.sendMessage({
        type: MESSAGES.SUBTITLE_SHOW,
        payload: { ...update, done: false, tabId: s.targetTabId },
        target: TARGETS.BACKGROUND,
      }).catch(() => {});
    }
  }

  // 服务端/网络终止：offscreen 自行收尾（popup 可能已经不在了，等它救场只会丢历史）
  function handleRemoteEnd(reason, errorMessage) {
    if (!session) return;
    if (reason === 'complete') {
      void endSession('complete');
      return;
    }
    // close() 是本地主动终止（用户 Stop、启动失败回滚、stop() 超时后的 teardown），
    // 不应误报成服务端/网络中断。stop() 正在收尾时 endSession 已负责后续流程；
    // 启动失败时 startStreamingLocked 的 catch 也会走统一 endSession。
    if (reason === 'closed') return;
    session.endedRemotely = true;
    // onError 可能刚写入更具体的 provider 错误；通用文案只做兜底。
    session.streamError ||= 'Stream ended by the server or network.';
    broadcastUpdate('error-status', {
      message: errorMessage || session.streamError,
    });
    void endSession('remote');
  }

  function watchMicrophoneTracks(s) {
    const tracks = s.stream?.getAudioTracks?.() || s.stream?.getTracks?.() || [];
    if (tracks.length === 0) {
      throw new Error('No audio input track is available. Check the microphone or fake-audio test configuration.');
    }
    if (tracks.some((track) => track.readyState === 'ended')) {
      throw new Error('Microphone disconnected. Check the input device and start again.');
    }
    s.micTrackListeners = tracks.map((track) => {
      const listener = () => {
        if (session !== s) return;
        s.streamError = 'Microphone disconnected. Check the input device and start again.';
        handleRemoteEnd('error', s.streamError);
      };
      track.addEventListener?.('ended', listener);
      return { track, listener };
    });
    if (tracks.some((track) => track.readyState === 'ended')) {
      throw new Error('Microphone disconnected. Check the input device and start again.');
    }
  }

  // 唯一收尾路径：finalize → teardown → 通知 background 清状态（它决定是否回收文档）
  async function endSession(reason) {
    if (!session) return;
    if (ending) return ending;
    ending = (async () => {
      const endedSession = session;
      session = null;
      endingSession = endedSession;
      const endedRemotely = reason === 'remote' || endedSession.endedRemotely;
      const streamGeneration = endedSession.streamGeneration;
      await drainSession(endedSession);
      await finalizeSession(reason, endedSession);
      const outcome = {
        historyError: endedSession.historyError || null,
        streamError: endedSession.streamError || null,
      };
      await teardownSession(endedSession);
      // fire-and-forget：先发消息让 background 收到并返回，stopStreaming 才能发
      // STREAM_STOP response；否则 closeDocument 在消息到达前杀死文档。
      void chrome.runtime.sendMessage({
        type: MESSAGES.STREAM_ENDED,
        payload: { reason: endedRemotely ? 'remote' : 'user', streamGeneration },
        target: TARGETS.BACKGROUND,
      }).catch(() => {});
      // 正常收尾也要广播 ended：popup 的按钮复位分支（applyStreamingState(false)）
      // 依赖它；此前只靠 error-status 兜底，正常停止路径的 UI 复位无人驱动（#60）。
      broadcastUpdate('ended', {});
      // fire-and-forget：background 处理这个消息时会 closeDocument。若在这里
      // await 它，STREAM_STOP 的 sendResponse 还没发出文档就被杀，popup 拿到
      // 超时/断连；不 await 让 stopStreaming 先返回，文档自然由 background 收。
      return outcome;
    })();
    try {
      return await ending;
    } finally {
      ending = null;
      endingSession = null;
    }
  }

  function startStreaming(payload) {
    if (session || starting) return Promise.resolve({ ok: false, error: Errors.ALREADY_RECORDING });
    starting = true;
    startCancelRequested = false;
    startingPromise = (async () => {
      try {
        return await startStreamingLocked(payload);
      } finally {
        starting = false;
        startingPromise = null;
        startCancelRequested = false;
      }
    })();
    return startingPromise;
  }

  function throwIfStartCancelled() {
    if (startCancelRequested) {
      throw globalThis.createError(Errors.STREAM_CANCELLED, 'Streaming was cancelled');
    }
  }

  async function startStreamingLocked(payload) {
    if (session) return { ok: false, error: Errors.ALREADY_RECORDING };

    const provider = (globalThis.PROVIDERS || []).find((p) => p.id === payload?.providerId);
    if (!provider?.supportsStreaming) {
      return { ok: false, error: globalThis.createError(Errors.API_ERROR, 'Provider does not support streaming') };
    }
    const apiKey = payload?.apiKey || '';
    if (!apiKey) return { ok: false, error: globalThis.createError(Errors.API_ERROR, 'API key required') };

    let stream;
    try {
      stream = await globalThis.openMicrophone(payload.audioInput || '');
    } catch (e) {
      return { ok: false, error: globalThis.createError(Errors.RECORD_ERROR, e.message || '') };
    }
    const fellBack = stream.fellBack === true;
    const micStream = stream.stream;
    if (startCancelRequested) {
      micStream?.getTracks?.().forEach((t) => t.stop());
      return {
        ok: false,
        error: globalThis.createError(Errors.STREAM_CANCELLED, 'Streaming was cancelled'),
      };
    }
    if (fellBack) broadcastUpdate('status', { text: 'Selected microphone is unavailable — using system default.', type: 'error' });

    const myStreamSeq = ++streamSeq;
    const streamGeneration = Number.isInteger(payload?.streamGeneration)
      ? payload.streamGeneration
      : myStreamSeq;
    const s = {
      streamSeq: myStreamSeq,
      streamGeneration,
      stream: micStream,
      context: null,
      capture: null,
      wsSession: null,
      providerId: provider.id,
      apiKey,
      // 请求的模型名原样存着，等下面 resolveStreamModel() 判定。这里先替用户
      // 兜底，回落就不可检测了：用户存的模型被换掉时再也听不到那句提醒
      // （issue #238）。
      model: payload.model || '',
      endpoint: payload.endpoint || undefined,
      subtitles: !!payload.subtitles,
      targetTabId: payload.targetTabId ?? null,
      finalText: '',
      partialText: '',
      textUpdateSent: false,
      targetSampleRate: 0,
      endedRemotely: false,
      finalSaved: false,
      micFallback: fellBack,
      resampler: null,
    };
    session = s;

    try {
      // 模型回落必须发生在采样率取值之前：AudioContext 建在最终模型的采样率上，
      // 否则会平白多一层重采样（并叠加 convert.js 的逐帧取整漂移）。
      // 解析规则与 Test Model / UI 共用（resolveStreamModel），三处不会各说各话。
      const resolvedModel = provider.resolveStreamModel(s.model);
      s.model = resolvedModel.model;
      if (resolvedModel.fellBack) {
        debugEvt('model-fallback', { requested: resolvedModel.requested, using: resolvedModel.model });
        // 模型回落要告诉用户：否则界面停在 Custom 里的旧模型名，实际跑的却是
        // 默认模型，用户无从得知（issue #238）。
        broadcastUpdate('status', {
          text: `Saved model "${resolvedModel.requested}" is not available — using ${resolvedModel.model}.`,
          type: 'error',
          sticky: true,
        });
      }
      const targetSampleRate = provider.sampleRateFor(s.model);
      s.targetSampleRate = targetSampleRate;

      // 直接把 AudioContext 建在目标采样率（同 popup 时代），浏览器做原生重采样
      let context;
      try {
        context = new AudioContext({ sampleRate: targetSampleRate });
      } catch {
        context = new AudioContext();
      }
      s.context = context;
      // 用实际 context.sampleRate（浏览器可能忽略 requested rate）建状态化重采样器，
      // 跨帧保留相位；teardown 时随 session 一起丢弃。
      s.resampler = globalThis.createResampler(context.sampleRate, targetSampleRate);
      await context.resume();
      throwIfStartCancelled();

      const wsSession = provider.createStreamSession({
        apiKey: s.apiKey,
        model: s.model,
        endpoint: s.endpoint,
        onResult: (r) => {
          if (!ending && (!session || session.streamSeq !== myStreamSeq)) return;
          onStreamResult(r);
        },
        onError: (e) => {
          const targetSession = endingSession || session;
          if (!targetSession || targetSession.streamSeq !== myStreamSeq) {
            debugEvt('ws-error-stale', {});
            return;
          }
          debugEvt('ws-error', { message: e?.message || String(e) });
          targetSession.streamError = e?.message || String(e);
          broadcastUpdate('error-status', { message: `Stream error: ${e.message}` });
        },
        onComplete: () => {
          if (!ending && (!session || session.streamSeq !== myStreamSeq)) return;
          debugEvt('ws-complete', {});
        },
        // 服务端/网络终止：offscreen 在常驻上下文里，必须自己收尾（不能等 popup）
        onEnd: (reason) => {
          debugEvt('ws-end-received', {});
          if (!ending && (!session || session.streamSeq !== myStreamSeq)) {
            debugEvt('ws-end-stale', {});
            return;
          }
          handleRemoteEnd(reason);
        },
        onEvent: (e) => debugEvt(e.ev, e),
      });
      try {
        await wsSession.ready;
      } catch (e) {
        debugEvt('ws-ready-fail', { message: e?.message || String(e) });
        wsSession.close();
        throw e;
      }
      s.wsSession = wsSession;
      throwIfStartCancelled();

      s.capture = globalThis.createPcmCapture({
        stream: micStream,
        context,
        frameSize: FRAME_SIZE,
        onFrame: onStreamFrame,
      });
      await s.capture.start();
      throwIfStartCancelled();
      watchMicrophoneTracks(s);
      startPcmStats(context.sampleRate, s.targetSampleRate);
      debugEvt('streaming-active-offscreen', { model: s.model });
      broadcastUpdate('status', { text: 'Streaming: speak, results will appear as you go.', type: 'success' });
      broadcastUpdate('active', {
        providerId: s.providerId,
        model: s.model,
        micFallback: fellBack,
      });
      return {
        ok: true,
        data: {
          streaming: true,
          model: s.model,
          micFallback: fellBack,
        },
      };
    } catch (e) {
      // 启动失败：状态已挂上（session !== null），统一收尾保持不变式
      const cancelled = e?.code === Errors.STREAM_CANCELLED.code;
      if (cancelled) {
        debugEvt('start-cancelled-offscreen', {});
      } else {
        debugEvt('start-error-offscreen', { message: e?.message || String(e) });
        broadcastUpdate('error-status', { message: `Cannot start streaming: ${e.message}` });
      }
      await endSession('user');
      return {
        ok: false,
        error: cancelled
          ? e
          : globalThis.createError(Errors.OFFSCREEN_ERROR, e.message || ''),
      };
    }
  }

  async function stopStreaming() {
    if (startingPromise) {
      startCancelRequested = true;
      try {
        await startingPromise;
      } catch {
        /* start reports its own failure */
      }
      if (!session) return { ok: true, data: { streaming: false, cancelled: true } };
    }
    if (!session) return { ok: false, error: Errors.NOT_RECORDING };
    const outcome = await endSession('user') || {};
    const data = { streaming: false };
    if (outcome.historyError) data.historyError = outcome.historyError;
    if (outcome.streamError) data.streamError = outcome.streamError;
    return { ok: true, data };
  }

  function setSubtitles(subtitles) {
    const value = !!subtitles;
    if (session) {
      session.subtitles = value;
      // 开关必须立即反映到浮层，而不是等下一句话（#57）：
      //   开 → 立即镜像当前已确认文本（没有文本则什么都不做，浮层本就该空）；
      //   关 → 显式发 SUBTITLE_HIDE 拆掉浮层（done:true 的自动淡出因 subtitles
      //        已置 false 被跳过，此前浮层会残留到最后一句 partial 直到刷新）。
      if (value) {
        const text = session.finalText.trim();
        const partial = session.partialText;
        if (text || partial) {
          chrome.runtime.sendMessage({
            type: MESSAGES.SUBTITLE_SHOW,
            payload: {
              reset: true, text, partial, done: false, tabId: session.targetTabId,
            },
            target: TARGETS.BACKGROUND,
          }).catch(() => {});
        }
      } else {
        chrome.runtime.sendMessage({
          type: MESSAGES.SUBTITLE_HIDE,
          payload: { tabId: session.targetTabId },
          target: TARGETS.BACKGROUND,
        }).catch(() => {});
      }
    }
    return { ok: true, data: { subtitles: !!subtitles } };
  }

  function getState() {
    if (!session) return { ok: true, data: { streaming: false } };
    const parts = [session.finalText, session.partialText].filter(Boolean).join(' ');
    return {
      ok: true,
      data: {
        streaming: true,
        providerId: session.providerId,
        model: session.model,
        targetTabId: session.targetTabId,
        micFallback: session.micFallback || false,
        text: parts.trim(),
        finalText: session.finalText,
        partialText: session.partialText,
      },
    };
  }

  // PCM 统计（与 popup 时代同形，1s 周期打点，诊断页观察丢帧）
  let pcmStats = { frames: 0, bytes: 0, lastRate: 0, lastTarget: 0 };
  let pcmTimer = null;
  function startPcmStats(sampleRate, targetRate) {
    pcmStats = { frames: 0, bytes: 0, lastRate: sampleRate, lastTarget: targetRate };
    if (pcmTimer) clearInterval(pcmTimer);
    pcmTimer = setInterval(() => {
      debugEvt('pcm-stats', {
        ctxRate: pcmStats.lastRate,
        target: pcmStats.lastTarget,
        framesPerSec: pcmStats.frames,
        bytesPerSec: pcmStats.bytes,
      });
      pcmStats.frames = 0;
      pcmStats.bytes = 0;
    }, 1000);
  }
  function stopPcmStats() {
    if (!pcmTimer) return;
    clearInterval(pcmTimer);
    pcmTimer = null;
    debugEvt('pcm-stats-final', {
      ctxRate: pcmStats.lastRate,
      target: pcmStats.lastTarget,
      framesPerSec: pcmStats.frames,
      bytesPerSec: pcmStats.bytes,
    });
  }

  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request?.target !== TARGETS.OFFSCREEN) return false;
    // 只认领流式家族（契约前缀，覆盖未来新增动作）。同一文档还有 offscreen.js
    // 的监听器（先注册）：Chrome 只取第一个实际回包的监听器，任何一侧替对方
    // 家族抢答（哪怕是 UNKNOWN_ACTION）都会把真实结果挤掉 —— #58 正来源于此。
    if (typeof request.type !== 'string' || !request.type.startsWith('asr:stream-')) return false;
    (async () => {
      switch (request.type) {
        case MESSAGES.STREAM_START:
          return await startStreaming(request.payload || {});
        case MESSAGES.STREAM_STOP:
          return await stopStreaming();
        case MESSAGES.STREAM_SET_SUBTITLES:
          return setSubtitles(request.payload?.subtitles);
        case MESSAGES.STREAM_STATE:
          return getState();
        default:
          return { ok: false, error: globalThis.createError(Errors.UNKNOWN_ACTION, 'Unknown message type') };
      }
    })()
      .then(sendResponse)
      .catch((e) => sendResponse({ ok: false, error: globalThis.createError(Errors.OFFSCREEN_ERROR, e.message || '') }));
    return true;
  });
})();
