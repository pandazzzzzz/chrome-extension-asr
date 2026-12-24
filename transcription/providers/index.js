/**
 * Provider 注册表 — 流式 provider 索引。
 *
 * 批量 providers（OpenAI / Deepgram）已随旧伪流式删除；当前注册两个 Qwen 协议家族：
 *   - QwenProvider          任务制 /api-ws/v1/inference（run-task）
 *   - QwenRealtimeProvider  会话制 /api-ws/v1/realtime（session.update）
 * 如需新增 provider，在此 push 进 PROVIDERS 即可，并在 popup.html / sidepanel.html /
 * options.html / offscreen.html 补上对应 <script>（见 AGENTS.md）。
 *
 * 注意：BaseProvider 必须先加载（globalThis.BaseProvider），再加载各 provider，
 * 最后加载本文件组装 PROVIDERS。
 */
globalThis.PROVIDERS = [
  globalThis.QwenProvider,
  globalThis.QwenRealtimeProvider,
].filter(Boolean);
