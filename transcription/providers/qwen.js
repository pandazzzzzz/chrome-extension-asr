/**
 * Qwen ASR provider (DashScope) — 真流式（WebSocket run-task 协议）。
 *
 * 协议文档（模型 ↔ 路径对照表）：https://docs.bailian.console.aliyun.com/zh/model-studio/realtime-websocket-overview
 * 本 provider 走**任务制** `/api-ws/v1/inference`：模型名放在 run-task 的 payload.model，
 * 服务端事件为 task-started / result-generated / task-finished / task-failed。
 *
 * 不要与**会话制** `/api-ws/v1/realtime` 混淆（Qwen-ASR-Realtime / Qwen-Audio-Realtime /
 * Omni-Realtime / LiveTranslate）：那条路径模型名在 URL query，事件是 session.* /
 * input_audio_buffer.* —— 见 isStreamModel 的白名单说明。
 *
 * 批量 transcribe() 已随旧伪流式删除；本 provider 只提供真 WebSocket 流式。
 */
class QwenProvider extends BaseProvider {
  static id = 'qwen';
  static name = 'Qwen (DashScope)';
  static hasEndpoint = true;
  static supportsStreaming = true;

  /**
   * 地域与对应公共域名。`custom` 兜底（业务空间专属域名 `wss://{WorkspaceId}.{region}.maas.aliyuncs.com/...`
   * 与第三方代理场景都从这里手填）。
   *
   * 注意：DashScope 旧域名 `dashscope.aliyuncs.com` 自 2026-09-30 起不再支持新特性，
   * 但现役端点仍可用 —— 故保留为默认。**API Key 必须与地域匹配**，跨地域混用会握手 401。
   */
  static regions = [
    { id: 'cn-beijing',     label: 'Beijing (华北2)',  endpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/inference' },
    { id: 'ap-southeast-1', label: 'Singapore (新加坡)', endpoint: 'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference' },
    { id: 'custom',         label: 'Custom',          endpoint: '' },
  ];

  /**
   * 可用 run-task 的模型白名单（模型 ↔ 协议对照见文件头）。
   * 覆盖主版本 + 带日期/规格后缀的快照版本（isStreamModel 前缀匹配）。
   */
  static streamModels = [
    'fun-asr-realtime',                 // Fun-ASR-Realtime（含 fun-asr-realtime-2026-02-28 快照）
    'fun-asr-flash-8k-realtime',        // 8k 电话场景；注意仅支持 8000 Hz 采样率
    'qwen-audio-3.1-asr-flash-streaming',
    'qwen-audio-3.0-asr-flash-streaming',
    'qwen-audio-3.1-asr-flash-message',
    'paraformer-realtime-v2',
    'paraformer-realtime-8k-v2',
  ];

  /** 真流式默认模型。
   *
   * 选 `qwen-audio-3.1-asr-flash-streaming` 而非 `fun-asr-realtime`：后者是较早的默认，
   * 但其免费额度已耗尽（用完即计费），而本模型额度池最大、16 kHz（与 AudioContext
   * 默认率一致，走 `resampleFloat32` 的 identity 快路径零开销）、且已实测识别准确。
   * 额度会变，这里只是「当下对用户最省钱的默认」—— 用户永远可在下拉里改回别的。
   */
  static defaultStreamModel = 'qwen-audio-3.1-asr-flash-streaming';

  /**
   * 模型下拉预置项（白名单的子集，见 BaseProvider.modelOptions）。
   *
   * 只列**当前对多数用户有免费额度**的模型 + 末项 Custom；`fun-asr-realtime` /
   * `fun-asr-flash-8k-realtime` 仍在 `streamModels` 白名单里（Custom 手填照样可用），
   * 只是免费额度耗尽后不再预置，避免用户一选就计费。label 不写额度（会过期）。
   */
  static modelOptions = [
    { model: 'qwen-audio-3.1-asr-flash-streaming', label: 'Qwen-Audio 3.1 Flash Streaming (16k)' },
    { model: 'qwen-audio-3.1-asr-flash-message', label: 'Qwen-Audio 3.1 Flash Message (16k)' },
    { model: 'qwen-audio-3.0-asr-flash-streaming', label: 'Qwen-Audio 3.0 Flash Streaming (16k)' },
    { model: 'paraformer-realtime-v2', label: 'Paraformer Realtime v2 (16k)' },
    { model: 'paraformer-realtime-8k-v2', label: 'Paraformer Realtime 8k v2 (8k 电话)' },
    { model: '', label: 'Custom…' },
  ];

  /**
   * 采样率例外表 —— **只有** 8k 电话场景模型需要偏离默认的 16000 Hz。
   *
   * 这两个模型**只接受 8000 Hz**（`paraformer-realtime-8k-v2` 的目录描述：「支持8kHz
   * 电话客服等场景下的实时语音识别」），用 16kHz 会被服务端拒绝。其余白名单模型
   * （`paraformer-realtime-v2` 目录描述为「支持任意采样率」）继承 `defaultSampleRate`。
   *
   * 键为模型名前缀，匹配规则见 BaseProvider.sampleRateFor（覆盖带日期后缀的快照，
   * 如 `fun-asr-flash-8k-realtime-2026-01-28`）。
   */
  static sampleRates = {
    'fun-asr-flash-8k-realtime': 8000,
    'paraformer-realtime-8k-v2': 8000,
  };

  /**
   * 实时流式 ASR 的默认 WebSocket endpoint。
   *
   * 官方推荐使用业务空间专属域名（并发/隔离/超时更好）：
   *   华北2（北京）  wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference
   *   新加坡        wss://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/inference
   * 但 WorkspaceId 因账号而异，无法给出可用默认值，故这里回落到公共 DashScope 域名
   * （华北2 北京）。**API Key 必须与地域匹配**，跨地域混用会握手 401。
   * 国际站/其他地域请显式填 Endpoint URL（见 docs/manual-verification.md）。
   */
  static getDefaultStreamEndpoint() {
    return 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
  }

  /**
   * 实时流式 ASR（WebSocket，run-task 协议，`/api-ws/v1/inference`）。
   *
   * 协议依据官方「客户端事件 / 服务端事件」文档与 paraformer-realtime-js demo：
   *   1. onopen → 发 run-task（task_group=audio / task=asr / function=recognition）
   *   2. task-started → ready resolve，之后才可发音频
   *   3. 音频帧以二进制 Int16Array 发送（采样率由 run-task 的 sample_rate 声明：
   *      16kHz，8k 电话模型为 8kHz / 16-bit / 单声道小端 PCM）
   *   4. result-generated → payload.output.sentence.text；sentence_end=true 为完整句；
   *      heartbeat=true 的心跳包跳过
   *   5. finish-task → task-finished；失败时服务端发 task-failed（header.error_message），
   *      连接被服务端关闭
   *
   * 参数取舍：
   *   - 不传 language_hints：服务端默认自动识别语种（Fun-ASR 系列最多只认 1 个值，
   *     硬编码 ['zh'] 会把英文等强制当中文；Message 系列则支持最多 4 个值）
   *   - heartbeat=true：持续静音时保活连接（否则超时断开）；心跳包由上面第 4 步过滤
   *   - 不传 disfluency_removal_enabled（Paraformer 参数，Fun-ASR/Qwen-Audio 无此表项）
   *   - intermediate_result_enabled 仅 Qwen-Audio-ASR-Flash-Message 主版本及日期快照
   *     需要（sentence_end=false）；其余模型默认就回中间结果，故不传以保持通用
   *
   * 采样率：**按模型自适应** —— `sample_rate` 取自 `sampleRateFor(streamModel)`，
   * 8k 电话模型（`fun-asr-flash-8k-realtime` / `paraformer-realtime-8k-v2`）发 8000，
   * 其余发 `defaultSampleRate`（16000）。调用方必须用**同一个** `sampleRateFor()` 结果
   * 建 AudioContext 并作为逐帧重采样的目标率（见 offscreen/offscreen-streaming.js
   * 的 startStreaming），
   * 否则发出去的 PCM 与声明的采样率不符，服务端会按错误速率解析音频。
   *
   * endpoint：**空串是错误**（NO_ENDPOINT），不是"未指定"。只有 `undefined`/省略才回落
   * 到 getDefaultStreamEndpoint()；Custom 地域没填 URL 必须明确失败，见下方守卫。
   *
   * 鉴权：浏览器 WebSocket 无法自定义 header，apiKey 走 URL query 参数。
   * ⚠️ `?api_key=` **未见于官方文档**（文档只写握手请求头 `Authorization: Bearer <key>`）；
   * 实测服务端接受该 query 参数（无参 → "No API-key provided."，带无效值 → "Invalid API-key
   * provided."），属未公开的兼容行为，可能随时失效，届时需重新评估浏览器侧的鉴权方案。
   * 安全边界：本方法由 offscreen document 调用；启动消息会经 background 内存
   * 转发一次，并在 offscreen 会话期间驻留。密钥不写入 storage，MV3 service
   * worker 也无法持长连接，这是浏览器扩展的固有取舍（密钥仍只来自本地加密存储）。
   *
   * @param {Object} opts 见 BaseProvider.createStreamSession 约定
   * @returns {{ ready: Promise<void>, sendAudio, stop, close }}
   *   ready：task-started 后 resolve；启动失败/超时（10s）reject —— 调用方应先 await
   *   再开始采音，避免丢掉 task-started 之前的音频。
   *   终止回调：onResult（逐句）、onError（失败）、onComplete（finish-task 确认）、
   *   onEnd（会话被服务端/网络终止，调用方应 teardown 并复位 UI）。
   *   调试回调：onEvent（可选）—— 协议各节点打点 { ev, ...detail }，供诊断页观测；
   *   未提供则零开销，且 detail 永不含 apiKey / 完整 wsUrl。
   */
  static createStreamSession({ apiKey, model, endpoint, onResult, onError, onComplete, onEnd, onEvent }) {
    if (!apiKey) throw globalThis.createError(globalThis.Errors.NO_API_KEY);

    // 协议事件打点（可选回调，未提供则无操作）。绝不携带 apiKey / 完整 wsUrl。
    function track(ev, detail) {
      if (onEvent) {
        try { onEvent({ ev, ...detail }); } catch { /* 打点失败不影响协议 */ }
      }
    }

    const streamModel = model || this.defaultStreamModel;
    const maxBufferedBytes = this.maxBufferedBytes;
    if (!this.isStreamModel(streamModel)) {
      throw globalThis.createError(
        globalThis.Errors.UNKNOWN,
        `"${streamModel}" is not usable with the run-task (/api-ws/v1/inference) protocol. ` +
          `Supported here: ${this.streamModels.join(', ')}. ` +
          'Session-protocol models (e.g. qwen3-asr-flash-realtime, *-omni-*-realtime, ' +
          '*-livetranslate-*) and batch models (e.g. qwen3-asr-flash) need a different client.',
      );
    }

    // 采样率随模型走（8k 电话模型必须发 8000，否则服务端拒绝）。调用方用同一个
    // sampleRateFor() 建 AudioContext 与重采样，故这里声明的速率与实际 PCM 一致。
    const sampleRate = this.sampleRateFor(streamModel);

    // 显式空串 = 调用方（Custom 地域）本应给出 URL 却没给。**不能**与"未指定 endpoint"
    // 混为一谈：后者才允许回落到 getDefaultStreamEndpoint()。若不在此拦住，空串会被
    // 下面的 `||` 吞掉 → 静默拨公共北京端点，而用户明明选了 Custom（地域与 API Key
    // 强绑定，拨错地域必然握手 401）。regions 表里 custom 项的 endpoint 本就是 ''，
    // 且 endpointFor('custom') === '' 是被测试锁定的契约 —— 故"空即错误"属于消费方。
    if (endpoint === '') {
      throw globalThis.createError(
        globalThis.Errors.NO_ENDPOINT,
        'Custom region requires an endpoint URL (e.g. ' +
          `wss://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference or ${this.getDefaultStreamEndpoint()}).`,
      );
    }

    const base = endpoint || this.getDefaultStreamEndpoint();
    // 只接受 wss:// 的 WebSocket URL。endpoint 字段占位符是 https://...，批量时代的配置
    // 可能留了 https REST URL（如 https://dashscope.aliyuncs.com/api/v1/...）—— 直接喂给
    // new WebSocket('https://…') 会抛 SyntaxError，且每次 Live Stream 都起不来。这里提前报错。
    if (!/^wss:\/\//i.test(base)) {
      const redacted = globalThis.Format?.endpointForTelemetry?.(base);
      throw globalThis.createError(
        globalThis.Errors.UNKNOWN,
        `"${redacted}" is not a WebSocket URL; streaming requires wss:// (e.g. ${this.getDefaultStreamEndpoint()})`,
      );
    }
    const sep = base.includes('?') ? '&' : '?';
    const wsUrl = `${base}${sep}api_key=${encodeURIComponent(apiKey)}`;

    const socket = new WebSocket(wsUrl);
    const taskId = this._generateUUID();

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
    ready.catch(() => {}); // 防调用方未 await 时产生 unhandled rejection
    const finished = new Promise((resolve) => {
      resolveFinished = resolve;
    });

    const readyTimer = setTimeout(() => {
      track('ready-timeout', { model: streamModel });
      fail(new Error('Timed out waiting for task-started (check model / API key)'));
    }, 10000);

    function markStarted() {
      if (readySettled) return;
      readySettled = true;
      started = true;
      clearTimeout(readyTimer);
      resolveReady();
      track('task-started', { model: streamModel, taskId });
    }

    // 终态：失败/服务端关闭/任务结束 —— 解锁 ready 与 finished，失败时上报，且只触发一次 onEnd。
    // onEnd 通知调用方（app）「会话已被服务端或网络终止」，由其统一走 teardown —— 否则 UI
    // 会一直停在 streaming 态：isStreaming=true、麦克风继续采、sendAudio 静默空转、按钮卡在 Stop。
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

    // 调用方主动 close（用户 Stop、启动失败回滚、stop 超时后的 teardown）不是
    // 网络故障。这里仍要解锁 ready/finished 并触发一次 onEnd，但不得调用 onError，
    // 否则 stopStreaming 刚显示的 "Streaming stopped." 会被迟到的 onclose 覆盖。
    function finishRequestedClose() {
      if (finishedSettled) return;
      finishedSettled = true;
      clearTimeout(readyTimer);
      if (!readySettled) {
        readySettled = true;
        rejectReady(new Error('Stream session closed before task-started'));
      }
      resolveFinished();
      track('session-end', { started, message: null, closeRequested: true });
      onEnd?.('closed');
    }

    socket.onopen = () => {
      track('ws-open', { taskId });
      const messageModel = 'qwen-audio-3.1-asr-flash-message';
      const needsIntermediateResults = streamModel === messageModel
        || streamModel.startsWith(`${messageModel}-`);
      socket.send(JSON.stringify({
        header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
        payload: {
          task_group: 'audio',
          task: 'asr',
          function: 'recognition',
          model: streamModel,
          parameters: {
            format: 'pcm',
            sample_rate: sampleRate,
            heartbeat: true, // 静音保活，防长时间无语音导致服务端超时断连
            // message 模型默认只在 finish-task 后出全量结果；实时字幕/partial
            // 必须显式开启，否则 UI 会一直等到 Stop 才有文字。
            ...(needsIntermediateResults
              ? { intermediate_result_enabled: true }
              : {}),
          },
          input: {},
        },
      }));
      track('run-task-sent', { model: streamModel, sampleRate });
    };

    socket.onmessage = (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return; // 非 JSON 帧（如二进制回包）忽略
      }

      const header = message?.header || {};
      switch (header.event) {
        case 'task-started':
          markStarted();
          break;
        case 'task-finished':
          // 任务正常结束（无论之前是否启动成功）
          if (!readySettled) {
            readySettled = true;
            rejectReady(new Error('Task finished before it started'));
          }
          finishedSettled = true;
          clearTimeout(readyTimer);
          resolveFinished();
          track('task-finished', { taskId });
          onComplete?.();
          onEnd?.('complete');
          socket.close();
          break;
        case 'task-failed':
          // 服务端失败并会关闭连接：上报错误并解锁等待
          const quotaCode = header.error_code === 'AllocationQuota.FreeTierOnly';
          track('task-failed', {
            message: header.error_message || header.error_code || 'Realtime task failed',
            errorCode: header.error_code,
          });
          fail(globalThis.createError(
            quotaCode ? globalThis.Errors.FREE_QUOTA_EXHAUSTED : globalThis.Errors.API_ERROR,
            header.error_message || header.error_code || 'Realtime task failed',
          ));
          break;
        case 'result-generated': {
          const sentence = message?.payload?.output?.sentence;
          if (!sentence || sentence.heartbeat) {
            // 心跳包（sentence_id=0）跳过 —— 但也计数，便于判断静音保活是否在跑
            if (sentence?.heartbeat) track('heartbeat', {});
            return;
          }
          const text = (sentence.text || '').trim();
          if (!text) return;
          track('result', {
            sentenceEnd: !!sentence.sentence_end,
            sentenceId: sentence.sentence_id,
            len: text.length,
          });
          onResult?.({
            text,
            sentenceEnd: !!sentence.sentence_end,
            sentenceId: sentence.sentence_id,
          });
          break;
        }
        default:
          break;
      }
    };

    // 握手失败（无效 Key / 地域不匹配 / 未开通模型）在浏览器里只表现为 onerror + onclose
    // code=1006，服务端返回的 401/403 文本被浏览器吞掉（控制台仅有 "HTTP Authentication
    // failed" 之类）。若 ready 尚未 settle，把错误明确指向「API Key 或地域」，否则用户只会
    // 看到泛化的 "WebSocket connection error"，无从下手。
    function handshakeError() {
      return new Error(
        'WebSocket handshake failed before task-started — usually an invalid API key, ' +
          'an API key from a different region, or a model not activated for this account. ' +
          'Check the API Key and the Endpoint region (Beijing / Singapore / other).',
      );
    }

    socket.onerror = () => {
      // 具体原因由 onclose 兜底（浏览器不暴露 WS 错误细节）
      track('ws-error', { finishedSettled, started, closeRequested, stopRequested });
      if (closeRequested || stopRequested) return;
      // task-started 之后的 error 是运行期网络故障，不是鉴权/握手失败；误报会让
      // 用户去查 API Key/地域，掩盖真正的断网。握手阶段的判断仍保留。
      if (!finishedSettled) {
        fail(started
          ? globalThis.createError(
            globalThis.Errors.NETWORK,
            'WebSocket connection lost after task-started. Check your network and retry.',
          )
          : handshakeError());
      }
    };

    socket.onclose = (event) => {
      // 网络断/服务端主动关闭：未正常结束也按终态处理，避免 stop() 永久挂起
      if (closeRequested || stopRequested) {
        finishRequestedClose();
        return;
      }
      if (!finishedSettled) {
        const reason = event?.reason || '';
        track('ws-close', { wasClean: !!event?.wasClean, code: event?.code, reason, started });
        // started=false：连接在任务启动前就断了 —— 握手鉴权失败或地址/地域错误。
        // started=true：任务正常跑过，中途断开是真正的网络问题。不能只触发 onEnd，
        // 否则用户只会看到 UI 静默回到 idle，不知道连接为何中断。
        fail(started
          ? globalThis.createError(
            globalThis.Errors.NETWORK,
            'WebSocket connection closed after task-started. Check your network and retry.',
          )
          : handshakeError());
      }
    };

    let lastBackpressureAt = 0;

    return {
      ready,
      sendAudio(int16Data) {
        // task-started 前丢弃（调用方应 await ready 后再采音）；非 Int16 拒发。
        // 返回 false 让调用方可观测丢帧，true 表示已交给 WebSocket。
        if (!started || socket.readyState !== WebSocket.OPEN) return false;
        if (!(int16Data instanceof Int16Array)) return false;
        // 128 KiB ≈ 4s @16k / 8s @8k mono s16。弱网时宁可丢帧，也不让
        // bufferedAmount 无界增长——后者会让识别延迟持续扩大且 Stop 排长队。
        const buffered = Number(socket.bufferedAmount) || 0;
        if (maxBufferedBytes > 0 && buffered + int16Data.byteLength > maxBufferedBytes) {
          const now = Date.now();
          if (now - lastBackpressureAt >= 5000) {
            lastBackpressureAt = now;
            track('audio-backpressure', {
              bufferedBytes: buffered,
              limit: maxBufferedBytes,
            });
          }
          return false;
        }
        socket.send(int16Data);
        return true;
      },
      async stop() {
        if (finishedSettled) return;
        // stop() 属于主动终止；等待确认期间 socket 关闭不应误报为网络断开。
        stopRequested = true;
        if (started && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({
            header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
            payload: { input: {} },
          }));
        } else {
          // 尚未启动（如启动失败）：关连接，onclose 会解锁 finished
          socket.close();
        }
        // 等服务端 task-finished 确认；但加超时兜底——服务端不回、连接又不关（弱网/代理卡住）
        // 时不能永久挂起，否则调用方 stopStreaming 卡住、teardown 不跑、麦克风常驻。
        track('stop-sent', { started, socketState: socket.readyState });
        // finished 先到时要清掉超时定时器，避免 timer 残留挂住 5s（已定态后仍触发 resolve，无意义）
        let timer = null;
        const winner = await Promise.race([
          finished.then(() => {
            if (timer) clearTimeout(timer);
            return 'finished';
          }),
          new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), 5000); }),
        ]);
        track('stop-done', { winner });
      },
      close() {
        track('ws-close-requested', { finishedSettled });
        closeRequested = true;
        socket.close();
      },
    };
  }

  /**
   * Validate credentials and model availability without sending any audio.
   * A run-task handshake exercises the same protocol as Live Stream; a bare
   * WebSocket connection alone cannot prove that the selected model is usable.
   *
   * 结论层级：拿到 task-started 即证明 key/模型/端点可调用 —— 测试成功；
   * 此后 finish-task 收尾阶段的服务端错误（如 AllocationQuota 额度闸门）
   * 属细节，不翻转结论。只有握手阶段的失败（key 无效、模型不可用、
   * 网络不通）才返回失败结果，供 UI 细分错误类型。
   */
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

  static _generateUUID() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      const v = c === 'x' ? r : (r & 0x3) | 0x8;
      return v.toString(16);
    });
  }
}

// 发送缓冲上限（字节）。可被测试/诊断读取，避免把调优常量散落在实现里。
QwenProvider.maxBufferedBytes = 128 * 1024;

globalThis.QwenProvider = QwenProvider;
