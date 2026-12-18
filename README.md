# Realtime ASR

A Manifest V3 Chrome extension for real-time speech to text. It streams Qwen or DashScope audio over a WebSocket and can copy the result or fill the focused page input.

There is no build step. Load this directory as an unpacked extension.

## Features

- Record the microphone or the active tab, then save the audio.
- Select an input device. The choice persists and falls back to the system default if the device disappears.
- Stream live transcription with partial and final sentences.
- Test the current endpoint, API key, and model without recording audio.
- Mirror the live transcript into a draggable subtitle overlay.
- Store the API key encrypted in `chrome.storage.local`.
- Keep transcription history in IndexedDB and export it as JSON.
- Use the popup, side panel, or options page. The popup and side panel follow the system color scheme.

## Permissions

The extension uses `storage` for local settings, `tabCapture` and `offscreen` for tab audio, `sidePanel` for long sessions, `activeTab` for fill and subtitles, and `scripting` for on-demand injection. It has no host permissions. The offscreen document opens only `wss://` WebSocket endpoints.

## WebSocket authentication

Browsers cannot set an `Authorization` header on a WebSocket handshake. The Qwen provider uses the service's `?api_key=...` query fallback. Treat URLs, browser diagnostics, and proxy logs as credential-bearing. Use a dedicated, least-privilege API key.

## License

MIT
