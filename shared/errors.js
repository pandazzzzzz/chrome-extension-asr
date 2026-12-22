/**
 * Errors — 统一错误码与错误构造辅助。
 *
 * 跨上下文返回错误时统一用 code，避免把各 provider 的原始错误直接透出。
 */
// 深冻结：Object.freeze 只冻结顶层，内层 {code,message} 仍可被改写，
// 而 normalizeError 靠 Errors[code].code === code 校验，改写会使校验失效。
globalThis.Errors = Object.freeze(
  Object.fromEntries(
    Object.entries({
      // 配置类
      NO_API_KEY: { code: 'NO_API_KEY', message: 'API key is required' },
      NO_ENDPOINT: { code: 'NO_ENDPOINT', message: 'Endpoint URL is required' },

      // API 类
      API_ERROR: { code: 'API_ERROR', message: 'Provider API error' },
      FREE_QUOTA_EXHAUSTED: { code: 'FREE_QUOTA_EXHAUSTED', message: 'Free quota is exhausted' },
      NETWORK: { code: 'NETWORK', message: 'Network error' },

      // 存储类
      STORAGE_ERROR: { code: 'STORAGE_ERROR', message: 'Storage operation failed' },

      // 消息 / 协议类
      UNKNOWN_ACTION: { code: 'UNKNOWN_ACTION', message: 'Unknown message type' },
      NO_RESPONSE: { code: 'NO_RESPONSE', message: 'No response' },
      TIMEOUT: { code: 'TIMEOUT', message: 'Operation timed out' },

      // 注入 / 采集类（background / content / offscreen 内联返回，统一登记）
      NO_TAB: { code: 'NO_TAB', message: 'No active tab' },
      NO_TEXT: { code: 'NO_TEXT', message: 'No text to fill' },
      NO_CONTENT: { code: 'NO_CONTENT', message: 'Cannot fill text on this page' },
      NO_FIELD: { code: 'NO_FIELD', message: 'No focused input field' },
      TAB_CAPTURE: { code: 'TAB_CAPTURE', message: 'Cannot capture tab audio' },
      NO_OFFSCREEN: { code: 'NO_OFFSCREEN', message: 'No offscreen document' },
      ALREADY_RECORDING: { code: 'ALREADY_RECORDING', message: 'Already recording' },
      NOT_RECORDING: { code: 'NOT_RECORDING', message: 'Not recording' },
      STREAM_CANCELLED: { code: 'STREAM_CANCELLED', message: 'Streaming was cancelled' },
      RECORD_ERROR: { code: 'RECORD_ERROR', message: 'Recording failed' },
      OFFSCREEN_ERROR: { code: 'OFFSCREEN_ERROR', message: 'Offscreen error' },

      // 未知
      UNKNOWN: { code: 'UNKNOWN', message: 'Unknown error' },
    }).map(([name, def]) => [name, Object.freeze(def)]),
  ),
);

/**
 * 把任意异常归一化为 { code, message }。
 * 保留 provider 原始错误信息（message），code 缺省为 API_ERROR。
 */
globalThis.normalizeError = function normalizeError(error, fallback = globalThis.Errors.API_ERROR) {
  const code = error?.code;
  // 仅认可 Errors 中真实定义的错误码（Object.hasOwn 避免原型属性名误查）
  if (code && Object.hasOwn(globalThis.Errors, code) && globalThis.Errors[code].code === code) {
    return { code, message: error.message };
  }
  return { code: fallback.code, message: error?.message || fallback.message };
};

/**
 * 由 Errors 定义构造带 code 的 Error 实例。
 * @param {{code:string,message:string}} def   Errors 中的某项
 * @param {string} [message]                   覆盖默认 message（保留原始错误详情）
 * @returns {Error & {code:string}}
 *
 * toJSON 必须显式定义：Error 的 message 是不可枚举属性，JSON.stringify(Error)
 * 只会产出 { code }（或 {}），消息经消息通道回传时会丢失，UI 只剩 "Unknown error"。
 * 响应体 { ok:false, error: createError(...) } 一律经 JSON 序列化，故此处补序列化。
 */
globalThis.createError = function createError(def, message) {
  const e = new Error(message || def.message);
  e.code = def.code;
  e.toJSON = function toJSON() {
    return { code: this.code, message: this.message };
  };
  return e;
};
