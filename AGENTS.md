# Repository Guidelines

## Project Structure & Module Organization
This repository is a Manifest V3 Chrome extension with **no bundler step** (load-unpacked, no build).

Layered layout (see `docs/ARCHITECTURE.md` for the full architecture):

- `manifest.json`: extension metadata, permissions, and entry points.
- `manifest.json` → `commands`: `_execute_action` (popup, `Ctrl+Shift+Y`), `open-side-panel` (`Ctrl+Shift+U`), `open-options` (**no default key** — the user assigns one at `chrome://extensions/shortcuts`). Reserved keys cannot be claimed: Chrome silently drops a `suggested_key` that collides with a browser shortcut (e.g. `Ctrl+Shift+O` = Bookmark Manager), leaving that command with an empty shortcut.
- `popup/`: popup UI. `popup.html` + `popup.css` are reused by `sidepanel/`. The shared classic-script runtime is split by responsibility: `app-state.js` (state/DOM/diagnostics/status), `app-ui.js` (forms/mutex), `app-recording.js` (mic/Tab capture + Save audio), `app-streaming.js` (Live Stream UI mirror + subtitles), `app-actions.js` (copy/fill/navigation), `app-config.js` (load/render/persist/sync), and `app.js` (bootstrap only). **Load order is a contract**: state, UI, recording, streaming, actions, config, bootstrap. `popup.css` defines the palette as `:root` custom properties and flips them under `@media (prefers-color-scheme: dark)` — the options page keeps its own inline copy of the same variables, so **add new colours as variables in both places**, never as literals in a rule.
- `sidepanel/`: persistent side panel (`sidepanel.html` — reuses the `popup/app-*.js` runtime + `popup.css`).
- `options/`: options page (`options.html` + `options.js`) — settings, history (with **Export JSON**, a local download via `createObjectURL`), storage status.
- `background/background.js`: service worker — message routing, offscreen coordination, fill-text/subtitle forwarding, history writes (`asr:history-add`), and the `commands.onCommand` handler (keyboard shortcuts). **`chrome.sidePanel.open()` must be called synchronously** — no `await` before it (not even `chrome.tabs.query`), or the user gesture is gone; pass `chrome.windows.WINDOW_ID_CURRENT` and let Chrome resolve the window.
- `content/content.js`: page dictation injection (`asr:fill-text`), loaded on demand via `activeTab` + `scripting` instead of a persistent `<all_urls>` content-script block. It needs no stylesheet; the fill path injects scripts only.
- `content/subtitle.js`: floating subtitle overlay (`asr:subtitle-show` / `asr:subtitle-hide`), also loaded on demand; renders into a **closed Shadow DOM** so page CSS/JS cannot reach it and its styles cannot leak out. The host remains in the light DOM, so a page can still hide/remove the whole overlay. Background probes with `tabs.sendMessage` before injecting, and both scripts have idempotent install guards. `activeTab` is granted by direct action/shortcut gestures, not by an independently opened side panel; restricted pages still return `NO_CONTENT`.
- `offscreen/`: offscreen document hosting **tab-audio capture and the Live Stream session** (`offscreen-streaming.js`): mic PCM capture and the provider WebSocket live here so they survive popup/sidepanel closure (MV3 service workers have no DOM/AudioContext and cannot hold them). Tab recordings are written to OPFS and returned as `{ file, mime, size }` metadata. The document is created/coordinated by `background`; popup/sidepanel are UI mirrors that re-sync via `asr:stream-state` on load.
- `audio/`: audio layer — `recorder.js` (MediaRecorder wrapper, mic + tab), `convert.js` (floatToInt16 / resampleFloat32), `devices.js` (input-device enumeration + `getUserMedia` constraints), `pcm-capture.js` + `pcm-worklet.js` (PCM frame capture via AudioWorklet for streaming; **frame size is a tuned constant** — the benchmark lives in the `FRAME_SIZE` comment in `offscreen/offscreen-streaming.js`). (VAD was removed with the old pseudo-streaming; server-side sentence-splitting handles streaming.)

Microphone selection: `#audioInput` in popup/sidepanel holds the chosen `deviceId` (`''` = system default) and persists it as `asrConfig.audioInput`. Device labels are only visible after the first successful `getUserMedia`, so the list is enumerated on load and refreshed after every grant; a stale id falls back to the default (`openMicrophone` in `audio/devices.js`).

- `transcription/`: transcription layer — `providers/base.js` (streaming interface + capability metadata: `streamModels` run-task whitelist, `regions`/`endpointFor()`, `sampleRates`/`sampleRateFor()`, `modelOptions`/`modelSelectionFor()`), `providers/qwen.js` (Qwen/DashScope realtime WebSocket, task protocol `/api-ws/v1/inference`; declares `regions` = Beijing / Singapore / Custom), `providers/qwen-realtime.js` (Qwen-Audio session protocol `/api-ws/v1/realtime`), `providers/index.js` (registry). `isStreamModel` is an **explicit whitelist**, not a name regex — Alibaba Cloud Bailian has several WebSocket protocols and names like `qwen3-asr-flash-realtime` contain "realtime" but use the session protocol `/api-ws/v1/realtime`. Region and endpoint are coupled in the provider metadata (a region maps to a `wss://` URL; `custom` leaves it empty for the user to type) because the API key must match the region. **An empty Custom endpoint is a hard error** (`Errors.NO_ENDPOINT`), never a silent fallback to the provider default — both `startStreaming` and the options Save reject it. The PCM sample rate is **per model**, not fixed: `sampleRates` holds only the exceptions (the 8k telephony models) and everything else inherits `defaultSampleRate`; `offscreen/offscreen-streaming.js` builds its `AudioContext` at `sampleRateFor(finalModel)` and must do so *after* the model fallback, so the declared `run-task.sample_rate` and the audio actually sent can never disagree. The Model dropdown is a **preset list, not the whitelist**: `modelOptions` is a curated subset of `streamModels` (the five models with free quota) plus a trailing `Custom…` sentinel (`model: ''`, structurally the same pattern as `regions`' `custom`) that reveals a text input; `modelSelectionFor()` maps a stored model to `{value, customText}` — a non-preset model (e.g. a dated snapshot or `fun-asr-realtime`) renders as Custom with the original text kept, never rewritten. Labels must describe only stable attributes (sample rate / scenario) — **never quota or pricing** (free quota resets monthly and expires). Every reader of "the current model" must go through `resolveModel()` (dropdown value, else the Custom input) — reading `#model.value` directly yields the empty sentinel in Custom mode. `popup/app-ui.js` and `options/options.js` must render the same stored config identically: both call `modelSelectionFor`. Batch transcribe and transcriber dispatch were removed with the old pseudo-streaming. The session provider runs the session in **server_vad** mode: the service ends the turn and commits the buffer itself, `input_audio_buffer.commit` is ignored in that mode, and a client that holds the audio instead trips the service's 30 s limit on the input buffer. Because audio capture stops before `stop()`, `stop()` appends the trailing silence the VAD needs and waits for the final transcript rather than committing. The service's answer for a committed utterance is `conversation.item.input_audio_transcription.completed` or `.failed`, keyed by `item_id`; `stop()` tracks the outstanding `item_id`s and reports a lost last utterance through `onError` when the tail could not be sent or an answer never arrived.
  - **Which model actually runs has exactly one decision point**: `provider.resolveStreamModel(requested)` → `{ model, requested, fellBack }` — `model` is the model the session runs, `fellBack` says the requested name was unavailable and was replaced. Three consumers read the rule from it and none of them may re-derive it: Live Stream (`offscreen/offscreen-streaming.js` replaces `s.model` with `resolved.model` and reports the fallback), the load-time notice and Save (`shared/config-ui.js` → `supersededModelNotice` / `resolveModelForSave` / `testModelWithFallback`, used by both `popup/app-config.js` and `options/options.js`), and Test Model. **The requested name travels unchanged to the resolver** — no caller may substitute it first, nor fall back to `provider.defaultStreamModel` itself, or the fallback becomes undetectable and the user is never told that their saved model was replaced.
- `store/`: storage layer — `config.js` (all config in `storage.local`; `save()` is a **merge**, not a replace — read-modify-write, so a writer that submits only the fields it edits (e.g. the options page) never wipes `audioType`/`subtitles`/`audioInput` set elsewhere; pinned by `tests/config.test.js`, issue #19), `crypto.js` (AES-GCM for API keys), `history.js` (transcription history, IndexedDB), `recordings.js` (tab recordings in same-origin OPFS; audio bytes never cross runtime messages).
- `messaging/`: cross-context message contract — `messages.js` (action types + `target` routing) + `client.js` (Promise `sendMessage` wrapper).
- `shared/`: cross-context helpers — `errors.js` (unified error codes + `createError` / `normalizeError`), `timeout.js` (`withTimeout` guard for promises that never settle), `format.js` (`Format.timestampForFile` — filesystem-safe timestamp shared by the audio download and the history export).
- `debug/bridge.js`: diagnostic telemetry bridge, injected as a content script (active only on the local debug page).
- `tests/`: browser-runnable smoke tests (`tests/p1-smoke-test.html` + `tests/p1-smoke-test.js`; the JS is external so the page also runs under the extension's MV3 CSP), `tests/e2e/` (Chrome-for-Testing extension E2E: real popup/background/offscreen/content chain, offscreen `WebSocket` mock, optional real-network gate), plus `stream-debug.html` + `serve-debug.js` (streaming diagnostics page and its loopback-only static server). **The server serves an exact allowlist of the diagnostic page and its redaction helper, and rejects a non-loopback `Host` header** — it is the repo's only component that opens a socket, so those guards are load-bearing: serving the repo root would expose `.env.local` (the real API key), serving `tests/` as a directory would expose local manual plans and exported logs, and skipping the `Host` check lets DNS rebinding read those files as same-origin. `tests/serve-debug.test.js` pins both. The page selects local audio/video for Record Tab tests; media files are not committed.
- `scripts/pack.js`: builds `extension.zip`. `samples/` holds small committed test fixtures; `temp/` is local-only scratch (gitignored).
- `icons/`: extension icons (`16`, `48`, `128` sizes).
- Root docs: `README.md`, `CONTRIBUTING.md`, `docs/ARCHITECTURE.md`.

Keep feature logic close to its runtime context (popup/sidepanel/options vs content vs background vs offscreen), and prefer small, focused files.

### Cross-context messaging
All messages are `{ type, payload, requestId, target? }`. `target` is **required in practice**: `chrome.runtime.sendMessage` broadcasts, so `background`, `offscreen`, and `content` each filter by `target` (`messaging/messages.js` → `TARGETS`). Missing `target` means "to background".

Current actions are defined **only** in `messaging/messages.js` (`MESSAGES` → `TARGETS`); do not enumerate them here — the list drifts. Add a new action there, then handle its `target` branch in the owning context. Responses are `{ ok: true, data }` or `{ ok: false, error: { code, message } }`.

Tab-recording state lives in **`background`** (`chrome.storage.session` key `tabRecording`), not in the popup: the recording runs in the offscreen document and outlives the popup, so `popup/app-recording.js` re-syncs its buttons on load via `asr:tab-record-state`. Never let the popup be the source of truth for "is a tab recording running". The finished recording's OPFS ref is persisted in `storage.local` under `pendingTabRecording:<popup|sidepanel>` (one slot per UI context, so the two UIs never erase each other); on load the popup restores its own slot only if the file still exists, and `RecordingStore.sweep()` removes files no pending slot references and older than 5 minutes.

The subtitle actions (`asr:subtitle-show` / `-hide`) turn the live transcript into a
floating overlay: the **offscreen stream session** mirrors each partial/final update, and
`background` forwards it to the tab captured when Live Stream was clicked (`payload.tabId`;
falling back to the active tab). This keeps the overlay on its original page if the
user switches tabs mid-session. Forwarding failures are swallowed on purpose — the
overlay is a side channel and must never break streaming.

### Global scripts (no modules)
Scripts attach to `globalThis` (never `window`) so the same file works in popup, sidepanel, options, **and the service worker** (`importScripts`) / offscreen. If you add a provider later, add its `<script>` tag to **`popup/popup.html`, `sidepanel/sidepanel.html`, `options/options.html`, and `offscreen/offscreen.html`** (the offscreen document is the real streaming host), and register it in `transcription/providers/index.js`. (Background does not load the transcription layer — it only handles message routing / offscreen coordination / fill-text.)

## Build, Test, and Development Commands
- `npm ci`: installs the four devDependencies (`puppeteer-core` for the gitignored `temp/` harness and the Chrome-for-Testing E2E runner; `husky` + `@commitlint/cli` + `@commitlint/config-conventional` for the commit-msg hook) from `package-lock.json`. The extension itself has **no runtime dependencies** and no build step.
- `npm run build`: placeholder (no compile step — load the directory unpacked).
- `npm run lint`: syntax check of every tracked `.js` file via `scripts/lint.js` (no dependencies); extend it if a style linter is added later.
- `npm run pack`: creates `extension.zip` for distribution via `scripts/pack.js` — tries **PowerShell .NET `ZipFile` first** (explicit entry paths; `Compress-Archive` flattens relative paths and breaks the archive), falls back to a dependency-free `node:zlib` zip writer (`node scripts/pack.js --node` forces the fallback). The PowerShell path is Windows-only (`pack.js` returns early off-win32), so CI always uses the fallback. Excludes `.git*`, `node_modules/`, `*.zip`, `tests/`, `docs/`, `temp/` and `.cache/` (local harness / Chrome-for-Testing installs, may hold ~200MB), agent-skill installs (`.agents/`, `.claude/`, `skills-lock.json`) and dev-only files (`package*.json`, `samples/`, `scripts/`, `.github/`, editor config, `README.md`; `LICENSE` is kept). Runs on any OS. `tests/pack.test.js` pins these rules.
- `npm test`: runs every Node suite listed in `package.json`'s `test` script — PCM helpers and the streaming provider contract (`run-task` payload shape incl. `sample_rate`, `modelOptions`/`modelSelectionFor`, `wss://` enforcement, post-handshake errors, all through an in-file fake `WebSocket`), microphone errors, `ConfigStore` merge/serialization/migration, popup + options config sync, offscreen messaging, background lifecycle/arbitration, history, OPFS recordings, content fill, on-demand injection, recorder fallback, PCM capture, debug redaction, the diagnostics server boundary, commit-lint rules, popup file split, and the packaged zip contents. **Do not add per-suite case counts here** — they drift; the script is the source of truth. No browser, no network, deterministic.
- `npm run test:e2e`: launches the unpacked extension in Chrome for Testing and drives the real popup/background/offscreen/content chain. It uses a fake microphone and an offscreen `WebSocket` mock for the zero-network live-stream path (16k/8k sample rates, partial/final text, subtitles, fill, history), plus Record Tab and Save audio. Install CfT with `npx browsers install chrome@stable --path .cache/chrome` or set `E2E_CHROME_PATH`; `ASR_TEST_API_KEY` adds the optional real-network handshake suite, and `ASR_TEST_SPEECH` can point to a local speech file. `npm run test:e2e:real` loads `ASR_TEST_API_KEY`, `ASR_TEST_ENDPOINT`, `ASR_TEST_MODEL`, `ASR_TEST_SPEECH`, and the optional `ASR_TEST_EXPECT` from `%USERPROFILE%\.chrome-asr-test.env` on Windows (or `$HOME/.chrome-asr-test.env` elsewhere) when the shell has not set them; copy `.env.example` to that external path and never put the filled file in the repo. Set `ASR_TEST_EXPECT` to the WAV's verified reference transcript to wait for the complete sentence and assert the final result/history instead of accepting any non-empty text; punctuation and whitespace are ignored.
- Diagnostic telemetry reaches only `localhost`/`127.0.0.1` on port `18923`: `manifest.json`'s `include_globs` pins the port and path (also pinned by `tests/pack.test.js`), so `E2E_PORT`, `SMOKE_PORT`, or a second `serve-debug.js` on another port serve the page but drop telemetry. The page shows an explicit warning instead of an endless "connecting"; `tests/e2e/run.js` asserts the live chain on the default port and that warning on any other port.
- `node scripts/check-manifest.js`: validates `manifest.json` and every path it references (popup, side panel, options, service worker, content scripts, icons), and checks declared icon sizes against the real PNG dimensions.

Local development:
1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Click **Load unpacked** and select this repository.
4. Reload the extension after edits.

Automated checks (Node):
- Syntax: `node --check <file>` for every `.js`.
- Unit tests: `npm test` (see above). `audio/convert.js` and the streaming providers are pure `globalThis` scripts with no browser APIs, so they run directly under Node; `store/history.js` still needs small mocks if you add cases for it.
- Browser smoke test: open `tests/p1-smoke-test.html` in Chrome (loads real modules, verifies crypto / config / messaging / error helpers). Runs in all three contexts — `file://`, `http://`, and `chrome-extension://` (the cases live in `tests/p1-smoke-test.js` so the page is not blocked by the extension CSP).
- Extension E2E: `npm run test:e2e` (see above). Uses CfT because stable Chrome ignores unpacked-extension command-line flags; the E2E mock suite pre-creates the offscreen document, then injects the fake WebSocket into that target before Live Stream starts.

CI (`.github/workflows/`): `ci.yml` runs the syntax check, manifest check, `npm test` and `npm run pack` on push/PR to `main` (Node 22.x), plus a `smoke` job that runs the browser smoke page in real Chrome via `tests/smoke-run.js` (puppeteer-core + the preinstalled google-chrome; loopback `serve-debug.js` with an exact-file allowlist extension; the runner also verifies the diagnostic page can load a selected local audio file) and an `e2e` job that installs CfT and runs `npm run test:e2e`; `codeql.yml` runs CodeQL static analysis (push/PR/weekly); `dependency-review.yml` checks new dependencies on PRs.

## Enforced Agent Rules

| Rule | Enforcement |
| --- | --- |
| New top-level Node suites must run in `npm test`. | `tests/test-suite-coverage.test.js` compares `tests/*.test.js` with the test script. |
| Shared cross-context scripts must use `globalThis`, not `window`. | `tests/agent-rules.test.js` checks the shared runtime directories and worker/offscreen entry points. |
| Keep the documented popup/side-panel shortcuts; leave `open-options` unassigned. | `tests/agent-rules.test.js` validates the manifest contract. |
| Load the provider stack in popup, side panel, options, and offscreen. | `tests/agent-rules.test.js` checks every HTML entry point. |
| One resolver decides which model runs, and the requested name reaches it unchanged. | `tests/agent-rules.test.js` checks the runtime directories, the UI doors, and this record. |
| Keep the project-local lease-verification skill tracked and free of Java/tool downloads. | `tests/agent-rules.test.js` and `tests/background-lease-verification.test.js`. |
| Rehearse offscreen lease regressions after changing their covered handlers. | `node .agents/skills/background-lease-verification/run.js` executes the real background handler suites. |
| Keep generated squash bodies exempt without weakening subject checks. | `tests/lint-push.test.js` and `scripts/lint-push.js`. |
| Pin GitHub Actions to full commit SHAs with version comments. | `tests/workflow-pins.test.js`. |

When correcting a repeated mistake, prefer a structural fix or executable check over another prose-only rule. Add its enforcement here; remove rules whose failure mode no longer exists.

## Coding Style & Naming Conventions
- JavaScript/CSS/HTML use 2-space indentation and semicolons, matching current files.
- Use descriptive `camelCase` for variables/functions (`handleTranscribe`, `showStatus`, `getActiveField`).
- Message contract names must match `messaging/messages.js` exactly (e.g. `request.type === MESSAGES.FILL_TEXT`) — never hardcode the string in `content/` (it loads `messages.js` first).
- Prefer `globalThis.X` over `window.X` for anything shared across contexts.

If you add lint/format tooling, keep rules aligned with the existing style and update `npm run lint`.

## Interaction & Accessibility Scope
- Target desktop mouse and keyboard interaction only. Do not add touch gestures, touch-target sizing, mobile breakpoints, or `touch-action` handling unless this policy changes.
- Every mouse-driven interaction needs a keyboard-equivalent path. A draggable overlay needs a focusable handle with keyboard movement or a non-drag alternative.
- Start dragging only from the primary mouse button (`event.button === 0`); context-menu clicks must not initiate a drag.

## Testing Guidelines
Manual validation before PR (each surface):
- **Popup**: record → stop → **Save audio** downloads a file; expand **Provider & audio settings**, edit config fields, and confirm they save; API key appears encrypted in `chrome.storage.local`.
- **Microphone selection**: the **Microphone** dropdown lists input devices (labels appear after the first permission grant); the choice applies to both recording and Live Stream and survives a reload; unplugging the chosen device falls back to the system default with a status message.
- **Live Stream**: select Qwen + enter API key → **Live Stream** → partial text appears while speaking, final text locks after each sentence → stop → result copyable / fillable → history shows one entry.
- **Side panel**: open panel; mic/tab/stream recording works; status persists.
- **Options**: settings save; history lists streaming results; storage status shows key present.
- **Content**: paste text into Result → `Fill into page` inserts it into a focused input; with an empty Result, Copy/Fill are disabled (nothing to act on).
- **Floating subtitles**: with **Subtitles** on, run a Live Stream and confirm the overlay appears on the active page, updates with partial/final text, and fades ~2s after Stop. Drag it only from the focusable handle with the primary mouse button; the handle must also move the overlay with the arrow keys, and a right-click must not start dragging.
- **Tab capture**: `Record Tab` keeps tab audio audible (must not mute the tab), writes the recording to OPFS, and `Save audio` downloads then removes it.
- Re-test install/update by reloading the extension.

This is the short version. For a step-by-step procedure with expected status strings, failure triage (debug event names) and pass criteria, see [`docs/manual-verification.md`](docs/manual-verification.md) — use it for manual validation; automated Live Stream coverage is provided by `npm run test:e2e`.

Known environment constraints: MV3 service worker has no DOM (`FileReader`/`MediaRecorder` unavailable there — use `Blob.arrayBuffer()`); tab capture must run in the offscreen document. In the sandboxed agent environment, `gh auth status` and GitHub API calls can report an invalid token when network access is blocked; retry with network access before treating the stored GitHub credentials as invalid. Logged-in status and `gh api user` must be verified outside the restricted-network run.

## Commit & Pull Request Guidelines
The full spec is **[`docs/COMMIT_CONVENTION.md`](docs/COMMIT_CONVENTION.md)** — follow it.

- Format `<type>: <title>`, types (lowercase): `feat`, `fix`, `perf`, `refactor`, `docs`, `test`, `build`, `ci`, `chore`, `style`, `revert`.
- `title` ≤ **80 chars** (aim ≤50); `body` ≤ **280 chars** and **≤72 chars per line**, separated by one blank line, explaining *why*.
- **No scope parentheses** (`feat(popup): …`) and **no `!`** (`feat!: …`); put the area in the title and declare breaking changes with a `BREAKING CHANGE:` footer.
- Imperative mood, no trailing period on the title.

Enforced, not just documented: `commitlint.config.mjs` + `.husky/commit-msg` reject non-conforming
messages at commit time, and CI lints both the commits in a PR and the PR title (which becomes the
squash-merge subject). `Merge …` / `Revert …` / `fixup!` / `squash!` are skipped by commitlint's
`defaultIgnores`. Run `npm run lint:commit` to check a branch locally.

PR checklist:
- Clear summary of behavior changes.
- Linked issue (for bugs/features).
- Reproduction and verification steps (manual-test checklist above).
- Screenshots or short recordings for popup/UI changes.
