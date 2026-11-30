# Background test coverage

This matrix records the executable coverage for the background service worker
and its runtime dependencies. It separates covered paths from the browser
boundary that still requires an operator environment.

| Area | Automated check | Status |
|---|---|---|
| Offscreen creation and reclamation | `npm test` (`tests/background-lifecycle.test.js`) | Covered |
| Stale `STREAM_ENDED` generation events | `npm test` (`tests/background-lifecycle.test.js`) | Covered |
| Service-worker restart and STOP recovery | `npm test`, `npm run test:e2e` | Covered |
| Microphone, Live Stream, and tab-recording leases | `npm test` (`tests/background-arbitration.test.js`) | Covered |
| Stream start, stop, cancellation, and history writes | `npm test` (`tests/offscreen-messaging.test.js`) | Covered |
| On-demand content-script injection and retry | `npm test` (`tests/on-demand-injection.test.js`) | Covered |
| Popup/offscreen/background state reconciliation | `npm test`, `npm run test:e2e` | Covered |
| Tab recording OPFS save and delayed cleanup | `npm test`, `npm run test:e2e` | Covered |
| Real popup/background/offscreen/content chain | `npm run test:e2e` | Covered with a mock provider |
| `runtime.onInstalled` cleanup | `npm test` (`tests/background-events.test.js`) | Covered |
| Command manifest registration | `npm run test:e2e` | Covered |
| Side-panel/options command handlers | `npm test` (`tests/background-events.test.js`) | Covered |
| Synchronous `sidePanel.open()` gesture requirement | `npm test` (`tests/background-events.test.js`) | Covered |
| Real provider network chain | `npm run test:e2e:real` | Explicit, environment-gated |
| Physical keyboard shortcut behavior | `docs/manual-verification.md` | Manual |
| System microphone and tab-audio audibility | `docs/manual-verification.md` | Manual |
| More-than-ten-minute live stream | `npm run test:e2e:long` | Automated, on demand |

`npm run test:e2e:real` intentionally exits non-zero when `ASR_TEST_API_KEY`
or `ASR_TEST_SPEECH` is missing. A missing credential must not be reported as
a successful real-network test run.
