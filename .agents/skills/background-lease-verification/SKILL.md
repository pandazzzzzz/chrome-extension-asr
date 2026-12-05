---
name: background-lease-verification
description: Run or refresh the repository's background offscreen lease regression coverage after changing background/background.js start/stop/STREAM_ENDED handlers, offscreen document ownership, generation tokens, or streaming/tab-recording mutual exclusion. This is code-executing regression coverage, not a TLA+ proof.
---

# Background lease verification

This repository executes the real `background/background.js` through Node's `vm` with
controlled Chrome mocks. The coverage is in `tests/background-lifecycle.test.js` and
`tests/background-arbitration.test.js`; it does not use Java or a temporary JDK.

## Coverage record

- Synced source commit: `38f4a0c1c34d3de63d982f4f84aec6dd344b3980`.
- The record describes the code at that commit, not uncommitted edits. After changing
  the covered code, rerun the checks and update the commit only after confirming the
  tests still describe the new behavior.
- `background/background.js:412` `handleStreamStart`: reserve audio, assign the persisted
  stream generation, claim the token only after a successful offscreen start.
- `background/background.js:459` `handleStreamStop`: timeout cleanup, newer-token guard,
  close failure handling, and flag/lease release ordering.
- `background/background.js:510` `handleStreamEnded`: stale generation/kind rejection,
  both-null service-worker restart recovery, and close-failure retention.
- `background/background.js:623` `handleTabRecordStart`: offscreen sharing and generation
  claim after a successful tab start.
- `background/background.js:696` `handleTabRecordStop`: token ownership, recovered-stop
  behavior, and timeout cleanup.
- `background/background.js:340` `isStreaming`, `:370` `reserveAudio`, `:387`
  `releaseAudio`, and `:569` `isTabRecording`: persisted flag reconciliation and the
  audio lease's cleanup paths.

## Coverage boundary

These suites reach the helper functions through message handlers; they do not directly
test `reserveAudio`, `releaseAudio`, `isStreaming`, or `isTabRecording`. Concurrent
different-kind `reserveAudio` calls and their exact lease-state outcomes are therefore
not covered here. Do not claim that these tests prove a general single-owner invariant.

## Run the check

```sh
node .agents/skills/background-lease-verification/run.js
```

Exit 0 means the code-executing regression cases pass. Any other exit code is a failed
check; do not describe it as a proof. The runner uses only Node and the repository's
tests, and never launches Java, downloads tools, or executes a temporary JDK.

## Refresh after code changes

1. Read the functions in the coverage record and the corresponding tests.
2. Run `node tests/background-lifecycle.test.js` and
   `node tests/background-arbitration.test.js` before changing the model or tests.
3. If the code changes behavior, update the tests and coverage record together. A failed
   test is a real finding until the code or test is shown to be wrong; do not delete or
   weaken a guard merely to make the suite pass.
4. Run `node .agents/skills/background-lease-verification/run.js` and `npm test`.
5. Update the sync commit only after the new tests and code have been checked together.

Do not broaden this into a claim about Chrome internals, network timing, OPFS writes,
provider behavior, or service-worker suspension beyond the mocks. Use `npm run test:e2e`
for the live extension chain. This skill replaces the earlier unfaithful TLA+ prototype;
it makes no formal-verification claim.
