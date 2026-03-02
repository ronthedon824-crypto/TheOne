# Gemini Live Voice Chat — Design

**Date:** 2026-03-01
**Status:** Approved
**Scope:** Add real-time voice conversation (mic-in, audio-out) to the OpenClaw web UI chat tab, routed through the OpenClaw gateway as a WebSocket proxy to the Gemini Live API.

---

## Goals

- Let users speak to the active agent directly from the chat tab in the web UI.
- Keep `GOOGLE_API_KEY` / `GEMINI_API_KEY` server-side at all times.
- Fit naturally into the existing gateway architecture and UI tab structure.
- Append voice transcripts to the existing chat session history.

## Non-goals (this version)

- Agent tool use during voice (function calling via Gemini Live) — follow-up.
- Speaker diarization.
- Custom wake word.
- Audio recording or export.
- Text streaming / SSE mode (separate concern).

---

## Architecture Overview

```
Browser (Lit UI)
  └─ WS binary → ws://gateway:18789/voice/live
                        │
                  VoiceLiveProxy (Node.js)
                        │
                  WS → wss://generativelanguage.googleapis.com
                            /ws/.../BidiGenerateContent?key=<API_KEY>

Gemini Live model: gemini-2.0-flash-live-001
Audio in:  16kHz PCM16 LE mono
Audio out: 24kHz PCM16 LE mono
```

The gateway acts as a dumb binary relay. It does not decode or re-encode audio. Each browser WebSocket connection gets its own isolated proxy instance.

---

## Connection Model

### Route

```
GET /voice/live
Headers:
  Authorization: Bearer <token>   (same token as existing gateway auth)
  Upgrade: websocket
```

Auth uses `authorizeHttpGatewayConnect` — the existing function used by all protected routes. Unauthorized upgrade requests receive HTTP 401 before the WS handshake completes.

### Session lifecycle

1. Browser opens WS to `/voice/live`
2. Gateway authenticates, creates `VoiceLiveProxy`, connects to Gemini Live WS
3. Gateway sends `0x12 ready` frame to browser
4. Browser sends `0x02 start` frame with `sessionKey`
5. Audio flows bidirectionally until browser sends `0x03 stop` or either side closes
6. Gateway sends `0x15 done`, both WS connections close

---

## Binary Wire Protocol

Both directions use a **1-byte type tag** prepended to each WebSocket binary message.

### Browser → Gateway

| Tag | Payload |
|-----|---------|
| `0x01` | Raw PCM audio chunk (16kHz PCM16 LE mono) |
| `0x02` | JSON: `{ type: "start", sessionKey: "<key>" }` |
| `0x03` | JSON: `{ type: "stop" }` or `{ type: "interrupt" }` |

### Gateway → Browser

| Tag | Payload |
|-----|---------|
| `0x11` | Raw PCM audio chunk (24kHz PCM16 LE mono) |
| `0x12` | JSON: `{ type: "ready" }` |
| `0x13` | JSON: `{ type: "transcript", role: "user"\|"model", text: "..." }` |
| `0x14` | JSON: `{ type: "error", message: "..." }` |
| `0x15` | JSON: `{ type: "done" }` |

---

## Gateway — New & Modified Files

### New files

**`src/gateway/voice-live-proxy.ts`**
Core proxy class. Takes an upgraded browser WebSocket, opens a Gemini Live WebSocket, sends the setup message (model, audio config), and relays binary frames bidirectionally. On Gemini transcript events, emits `0x13` frames to the browser.

**`src/gateway/voice-live-session.ts`**
Session lifecycle helpers: 30-second idle timeout, cleanup on browser WS close, error normalization.

**`src/gateway/server-voice-live.ts`**
HTTP upgrade route handler. Calls `authorizeHttpGatewayConnect`, rejects unauthorized upgrades with HTTP 401, creates a `VoiceLiveProxy` instance per accepted connection.

### Modified files

**`src/gateway/server-http.ts`**
Register the `/voice/live` upgrade path alongside existing WS routes.

**`src/gateway/server.impl.ts`**
Pass auth config and resolved API key into the voice route during startup.

---

## Browser UI — New & Modified Files

### New files

**`ui/src/ui/audio/pcm-capture-worklet.ts`**
AudioWorklet processor running in the audio rendering thread. Receives 128-sample float32 blocks from the mic, converts to Int16 PCM (×32767, clamped), posts buffer to main thread. Avoids deprecated `ScriptProcessorNode`.

**`ui/src/ui/controllers/voice-live.ts`**
Manages the full browser-side voice session:
- `getUserMedia({ audio: true })`
- Creates `AudioContext` at 16kHz
- Loads the PCM capture worklet
- Opens WS to `/voice/live` with Bearer token
- Sends `0x01` audio frames from worklet
- Receives `0x11` audio frames → queues into `AudioContext` playback buffer
- Receives `0x13` transcript frames → surfaces to overlay and chat history
- `openVoiceSession(sessionKey)` / `closeVoiceSession()` public API

**`ui/src/ui/components/voice-overlay.ts`**
Lit Web Component. Modal overlay displayed over the chat panel when voice is active.

```
┌─────────────────────────────────────────────────────┐
│  🎤  Voice Chat                              [✕ End] │
├─────────────────────────────────────────────────────┤
│          [animated waveform / pulse ring]            │
│              Listening...                            │
├─────────────────────────────────────────────────────┤
│  You:   "what's the weather like today?"            │
│  AI:    "It's sunny in your area..."                │
├─────────────────────────────────────────────────────┤
│         [🔇 Mute]          [⏹ End session]          │
└─────────────────────────────────────────────────────┘
```

Status labels: `Connecting…` → `Listening…` → `Speaking…` → `Muted` → `Error: <msg>`

### Modified files

**`ui/src/ui/views/chat.ts`**
Add mic button to the input bar between attach and send:
```
[📎 attach] [type here...] [🎤] [➤ send]
```
Disabled when chat is busy. Tooltip: `"Start voice conversation"`.

**`ui/src/ui/app-view-state.ts`**
Add `voiceLiveActive: boolean` to `AppViewState`.

**`ui/src/ui/app-render.ts`**
Render `<voice-overlay>` component when `voiceLiveActive` is true.

---

## Error Handling

### Browser-side

| Situation | Behavior |
|---|---|
| Mic permission denied | Show inline error, close overlay, no WS opened |
| Gateway unreachable | Show `"Could not connect to gateway"`, release mic |
| WS drops mid-session | Auto-retry once after 1.5s; on second failure show `"Connection lost"` |
| AudioContext suspended | Resumed automatically on mic button click (user gesture) |

### Gateway-side

| Situation | Behavior |
|---|---|
| API key not set | Send `0x14 error` immediately after upgrade, close WS |
| Gemini WS fails to connect | Send `0x14 error`, log `warn`, close browser WS |
| Gemini quota / billing error | Forward in `0x14` frame; do not retry |
| Gemini WS drops mid-session | Send `0x14 error: "Gemini connection lost"`, close browser WS |
| Browser WS drops | Immediately terminate Gemini WS; no zombie sessions |
| 30s idle (no audio received) | Send `0x15 done`, close both WS connections |

### Security

| Concern | Mitigation |
|---|---|
| Unauthenticated upgrade | HTTP 401 before WS handshake if token invalid |
| API key exposure | Never sent to browser; used server-side only |
| SSRF | Gemini endpoint is hardcoded; no user-controlled URL |
| Audio retention | Audio bytes never written to disk |

---

## File Summary

### New (6 files)

```
src/gateway/voice-live-proxy.ts
src/gateway/voice-live-session.ts
src/gateway/server-voice-live.ts
ui/src/ui/controllers/voice-live.ts
ui/src/ui/components/voice-overlay.ts
ui/src/ui/audio/pcm-capture-worklet.ts
```

### Modified (5 files)

```
src/gateway/server-http.ts
src/gateway/server.impl.ts
ui/src/ui/views/chat.ts
ui/src/ui/app-view-state.ts
ui/src/ui/app-render.ts
```
