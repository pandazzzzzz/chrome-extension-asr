/**
 * 共享 config-UI 渲染规则（popup/app-*.js 与 options/options.js 共用）。
 *
 * "两个入口页必须把同一份存储配置渲染一致" 是仓库的明确不变量 —— 但 region
 * 的 legacy-endpoint 归属规则和模型下拉的填充此前各写了一遍，写法已开始分叉。
 * 这里把**决策规则**抽成纯函数（不碰 DOM），两页只保留各自的 DOM 绑定；
 * invariant 从"靠人肉同步"变成"靠单一实现"。
 *
 * 挂载在 globalThis 上，与 shared/format.js 一致 —— 不用 ES module，因为
 * 扩展页靠 <script src> 按顺序加载普通脚本（见 AGENTS.md「Global scripts」）。
 */
globalThis.ConfigUI = (() => {
  const CUSTOM_MODEL_PATTERN = /^[A-Za-z0-9._:-]+$/;
  const CUSTOM_MODEL_MAX_LENGTH = 128;

  /**
   * 全角 ASCII 标点归一化成半角（U+FF01–U+FF5E → U+0021–U+007E），
   * 全角空格 U+3000 → 普通空格。
   *
   * 起因：中文输入法在中文态下打出的连字符是全角 "－"(U+FF0D)，肉眼看与
   * "-" 完全一样，却过不了上面的字符集校验，用户看到的提示又只说"只能用
   * 字母数字"，指向错误的根因。归一化放在边界（校验函数）里做一次，
   * 存进配置的模型名永远是半角。
   */
  function normalizeModelName(value) {
    const raw = String(value == null ? '' : value);
    let out = '';
    for (const ch of raw) {
      const code = ch.codePointAt(0);
      if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
      else if (code === 0x3000) out += ' ';
      else out += ch;
    }
    return out.trim();
  }

  function validateCustomModel(value) {
    const model = normalizeModelName(value);
    if (!model) return { ok: false, value: model, error: 'Model name is required.' };
    if (model.length > CUSTOM_MODEL_MAX_LENGTH) {
      return { ok: false, value: model, error: `Model name must be ${CUSTOM_MODEL_MAX_LENGTH} characters or fewer.` };
    }
    if (!CUSTOM_MODEL_PATTERN.test(model)) {
      // 报出具体是哪个字符坏了：字符集报错指向笼统，用户看不出自己输入的
      // 名字哪里有问题（真实案例：中文输入法打出的全角连字符 U+FF0D）。
      const offending = Array.from(model).find((ch) => !CUSTOM_MODEL_PATTERN.test(ch)) || model[0];
      const code = offending.codePointAt(0).toString(16).toUpperCase().padStart(4, '0');
      return {
        ok: false,
        value: model,
        error: `Model name must use letters, numbers, dot, underscore, colon, or hyphen. `
          + `Offending character: ${JSON.stringify(offending)} (U+${code}).`,
      };
    }
    return { ok: true, value: model };
  }

  /**
   * 决定 region 下拉的选中值。
   *
   * 优先级：已存且仍在 provider 列表里的 region > legacy custom（老配置没有
   * region 字段但存了 endpoint —— 可能是 wss URL，也可能是批量时代残留的
   * https REST URL，一律归为 custom 保留原值，不猜地域、不静默改写用户数据）
   * > provider 首个地域 > 'custom' 兜底。
   *
   * @param {Array<{id: string}>} regions 当前 provider 的 regions 元数据
   * @param {string} savedRegion 存储里的 region（老配置为 ''）
   * @param {string} savedEndpoint 存储里的 endpoint
   * @returns {{value: string, legacyCustom: boolean}} legacyCustom=true 表示走了
   *   legacy 规则（调用方可据此打点/提示），value 为 <select> 应取的值
   */
  function resolveRegionSelection(regions, savedRegion, savedEndpoint) {
    const list = regions || [];
    if (savedRegion && list.some((r) => r.id === savedRegion)) {
      return { value: savedRegion, legacyCustom: false };
    }
    if (!savedRegion && savedEndpoint) {
      return { value: 'custom', legacyCustom: true };
    }
    return { value: list[0]?.id || 'custom', legacyCustom: false };
  }

  /**
   * 重建 region <select> 的 <option> 列表并选中 resolved 值。
   * 仅操作 DOM，不含决策 —— 决策在 resolveRegionSelection（两页共用）。
   *
   * @param {HTMLSelectElement} selectEl
   * @param {Array<{id: string, label: string}>} regions
   * @param {string} selectedValue resolveRegionSelection().value
   */
  function populateRegionOptions(selectEl, regions, selectedValue) {
    selectEl.innerHTML = '';
    for (const r of regions || []) {
      const opt = document.createElement('option');
      opt.value = r.id;
      opt.textContent = r.label;
      selectEl.appendChild(opt);
    }
    selectEl.value = selectedValue;
  }

  /**
   * 模型下拉的选中态：provider 元数据（modelSelectionFor）映射 savedModel 到
   * 「预置项 value / Custom + 手填文本」。provider 未实现该方法（或无 provider）
   * 时退化为纯 Custom 态，手填框保留原文本。
   *
   * @param {object|null} provider
   * @param {string} savedModel
   * @returns {{value: string, customText: string}}
   */
  function resolveModelSelection(provider, savedModel) {
    if (provider?.modelSelectionFor) {
      return provider.modelSelectionFor(savedModel);
    }
    return { value: '', customText: savedModel || '' };
  }

  /**
   * 已保存的模型是否已被取代（存了旧模型名，会话实际会跑默认模型）。
   * 供 popup / options 在加载配置后提示用户：没有提示，界面会一直停在
   * Custom 里的旧模型名，而实际跑的是另一个模型（issue #238）。
   *
   * 判定委托给 provider.resolveStreamModel —— 与 Live Stream、Test Model
   * 用同一条规则，三处不会各说各话。
   *
   * @param {object|null} provider
   * @param {string} savedModel
   * @returns {string} 提示文案；模型可用（或没有可回落的默认值）时返回 ''
   */
  function supersededModelNotice(provider, savedModel) {
    if (!provider?.resolveStreamModel) return '';
    const resolved = provider.resolveStreamModel(savedModel);
    if (!resolved.fellBack) return '';
    return `Saved model "${resolved.requested}" is not available — using ${resolved.model}.`;
  }

  /**
   * 保存配置时应落盘的模型名：被取代的旧模型名换成会话真正会跑的模型，
   * 其余原样保留（有效的自定义模型、预置项都不动）。
   * 不做这一步，每次保存都会把过期值原样写回（issue #238）。
   *
   * @param {object|null} provider
   * @param {string} model 用户当前选中的模型名
   * @returns {string}
   */
  function resolveModelForSave(provider, model) {
    if (!provider?.resolveStreamModel) return model;
    return provider.resolveStreamModel(model).model || model;
  }

  /**
   * Test Model 的统一流程（popup 与 options 共用，issue #238）。
   *
   * 先测用户此刻填的模型（含未保存的 Custom 草稿）。若它不可用，且它正是被取代
   * 的旧模型名，再测一次会话真正会跑的模型：Live Stream 实际跑的是后者，
   * 只报前者的失败就会与 Live Stream 的结果矛盾。
   *
   * @param {object} provider
   * @param {string} requestedModel 用户填的模型
   * @param {(model: string) => Promise<{ok: boolean, model?: string}>} test
   * @returns {Promise<{requested: {ok: boolean}, superseded: {requested: string, model: string, ok: boolean} | null}>}
   */
  async function testModelWithFallback(provider, requestedModel, test) {
    const requested = await test(requestedModel);
    if (requested.ok || !provider?.resolveStreamModel) {
      return { requested, superseded: null };
    }
    const resolved = provider.resolveStreamModel(requestedModel);
    if (!resolved.fellBack) return { requested, superseded: null };
    const fallback = await test(resolved.model);
    return {
      requested,
      superseded: { requested: resolved.requested, model: resolved.model, ok: fallback.ok },
    };
  }

  /**
   * 重建模型 <select> 的 <option> 列表。选项来自 provider.modelOptions；
   * 无预置选项时保留一个 Custom 项（值走手填文本框），下拉不至于空白。
   * 仅操作 DOM，选中态由调用方按 resolveModelSelection 的结果设置。
   *
   * @param {HTMLSelectElement} selectEl
   * @param {object|null} provider
   */
  function populateModelOptions(selectEl, provider) {
    const options = provider?.modelOptions || [];
    const list = options.length ? options : [{ model: '', label: 'Custom…' }];
    selectEl.innerHTML = '';
    for (const o of list) {
      const opt = document.createElement('option');
      opt.value = o.model;
      opt.textContent = o.label || o.model || 'Custom…';
      selectEl.appendChild(opt);
    }
  }

  return {
    normalizeModelName,
    validateCustomModel,
    resolveRegionSelection,
    populateRegionOptions,
    resolveModelSelection,
    populateModelOptions,
    supersededModelNotice,
    resolveModelForSave,
    testModelWithFallback,
  };
})();
