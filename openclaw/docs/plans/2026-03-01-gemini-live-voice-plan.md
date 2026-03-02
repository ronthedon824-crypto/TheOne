# Gemini Live Voice Chat — Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Add a real-time voice conversation button to the OpenClaw web UI chat tab, routing audio through the gateway to Gemini Live API.

**Architecture:** The browser captures mic audio via AudioWorklet, sends raw PCM16 frames over a dedicated WebSocket to `/voice/live` on the gateway, which proxies them to the Gemini Live API WebSocket. Gemini audio responses flow back the same way. Transcripts are appended to the chat session history.

**Tech Stack:** TypeScript ESM, Node.js `http`/`ws`, Gemini Live API (BidiGenerateContent WebSocket), Web AudioWorklet API, Lit Web Components, Vitest.

---

## Reference

- Design doc: `docs/plans/2026-03-01-gemini-live-voice-design.md`
- Gemini Live API WS endpoint: `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=<API_KEY>`
- Audio in (browser → Gemini): 16 kHz PCM16 LE mono
- Audio out (Gemini → browser): 24 kHz PCM16 LE mono
- Existing auth pattern: `src/gateway/auth.ts` → `authorizeHttpGatewayConnect`
- Existing WS pattern: `src/gateway/server-http.ts`
- Existing Lit UI pattern: `ui/src/ui/components/resizable-divider.ts`
- Run tests: `bunx vitest run <file>` or `pnpm test`
- Type-check: `pnpm tsgo`

---

## Task 1: Binary frame helpers (gateway)

Shared encode/decode utilities for the `0xNN` binary frame protocol. Pure functions — easy to unit-test first.

**Files:**
- Create: `src/gateway/voice-live-frames.ts`
- Create: `src/gateway/voice-live-frames.test.ts`

---

**Step 1: Write the failing tests**

```typescript
// src/gateway/voice-live-frames.test.ts
import { describe, expect, it } from "vitest";
import {
  FRAME,
  encodeControlFrame,
  encodeAudioFrame,
  decodeFrame,
} from "./voice-live-frames.js";

describe("encodeAudioFrame", () => {
  it("prepends the audio tag byte", () => {
    const pcm = new Uint8Array([0x01, 0x02, 0x03]);
    const result = encodeAudioFrame(pcm, FRAME.BROWSER_AUDIO);
    expect(result[0]).toBe(FRAME.BROWSER_AUDIO);
    expect(result.slice(1)).toEqual(pcm);
  });
});

describe("encodeControlFrame", () => {
  it("serializes JSON with the tag byte prefix", () => {
    const buf = encodeControlFrame(FRAME.GW_READY, { type: "ready" });
    expect(buf[0]).toBe(FRAME.GW_READY);
    const json = JSON.parse(Buffer.from(buf.slice(1)).toString("utf8"));
    expect(json).toEqual({ type: "ready" });
  });
});

describe("decodeFrame", () => {
  it("returns tag and audio payload for audio frames", () => {
    const pcm = new Uint8Array([10, 20, 30]);
    const encoded = encodeAudioFrame(pcm, FRAME.BROWSER_AUDIO);
    const decoded = decodeFrame(Buffer.from(encoded));
    expect(decoded.tag).toBe(FRAME.BROWSER_AUDIO);
    expect(decoded.isAudio).toBe(true);
    expect(decoded.audio).toEqual(Buffer.from(pcm));
  });

  it("returns tag and parsed JSON for control frames", () => {
    const encoded = encodeControlFrame(FRAME.BROWSER_START, {
      type: "start",
      sessionKey: "abc",
    });
    const decoded = decodeFrame(Buffer.from(encoded));
    expect(decoded.tag).toBe(FRAME.BROWSER_START);
    expect(decoded.isAudio).toBe(false);
    expect(decoded.control).toEqual({ type: "start", sessionKey: "abc" });
  });

  it("returns null for empty buffer", () => {
    expect(decodeFrame(Buffer.alloc(0))).toBeNull();
  });
});
```

**Step 2: Run to confirm failure**

```bash
bunx vitest run src/gateway/voice-live-frames.test.ts
```
Expected: `FAIL` — cannot find module `./voice-live-frames.js`

---

**Step 3: Write the implementation**

```typescript
// src/gateway/voice-live-frames.ts

/** 1-byte type tags for the binary frame protocol. */
export const FRAME = {
  // Browser → Gateway
  BROWSER_AUDIO: 0x01,
  BROWSER_START: 0x02,
  BROWSER_STOP: 0x03,
  // Gateway → Browser
  GW_AUDIO: 0x11,
  GW_READY: 0x12,
  GW_TRANSCRIPT: 0x13,
  GW_ERROR: 0x14,
  GW_DONE: 0x15,
} as const;

export type FrameTag = (typeof FRAME)[keyof typeof FRAME];

export type DecodedFrame =
  | { tag: FrameTag; isAudio: true; audio: Buffer }
  | { tag: FrameTag; isAudio: false; control: unknown };

const AUDIO_TAGS = new Set<number>([FRAME.BROWSER_AUDIO, FRAME.GW_AUDIO]);

export function encodeAudioFrame(pcm: Uint8Array, tag: FrameTag): Buffer {
  const buf = Buffer.allocUnsafe(1 + pcm.byteLength);
  buf[0] = tag;
  buf.set(pcm, 1);
  return buf;
}

export function encodeControlFrame(tag: FrameTag, payload: unknown): Buffer {
  const json = Buffer.from(JSON.stringify(payload), "utf8");
  const buf = Buffer.allocUnsafe(1 + json.byteLength);
  buf[0] = tag;
  json.copy(buf, 1);
  return buf;
}

export function decodeFrame(buf: Buffer): DecodedFrame | null {
  if (buf.length === 0) return null;
  const tag = buf[0] as FrameTag;
  const payload = buf.slice(1);
  if (AUDIO_TAGS.has(tag)) {
    return { tag, isAudio: true, audio: payload };
  }
  const control = JSON.parse(payload.toString("utf8")) as unknown;
  return { tag, isAudio: false, control };
}
```

**Step 4: Run to confirm pass**

```bash
bunx vitest run src/gateway/voice-live-frames.test.ts
```
Expected: all tests `PASS`

**Step 5: Type-check**

```bash
pnpm tsgo
```
Expected: no errors

**Step 6: Commit**

```bash
scripts/committer "gateway: add voice live binary frame helpers" \
  src/gateway/voice-live-frames.ts \
  src/gateway/voice-live-frames.test.ts
```

---

## Task 2: Session lifecycle (gateway)

Idle-timeout and cleanup logic for a voice proxy session.

**Files:**
- Create: `src/gateway/voice-live-session.ts`
- Create: `src/gateway/voice-live-session.test.ts`

---

**Step 1: Write the failing tests**

```typescript
// src/gateway/voice-live-session.test.ts
import { describe, expect, it, vi } from "vitest";
import { createVoiceLiveSession } from "./voice-live-session.js";

describe("createVoiceLiveSession", () => {
  it("calls onTimeout after idle period with no audio", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const session = createVoiceLiveSession({ idleTimeoutMs: 1000, onTimeout });

    vi.advanceTimersByTime(1001);
    expect(onTimeout).toHaveBeenCalledOnce();

    session.destroy();
    vi.useRealTimers();
  });

  it("resets idle timer on audio received", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const session = createVoiceLiveSession({ idleTimeoutMs: 1000, onTimeout });

    vi.advanceTimersByTime(800);
    session.onAudioReceived(); // reset
    vi.advanceTimersByTime(800); // still only 800ms since last audio
    expect(onTimeout).not.toHaveBeenCalled();

    vi.advanceTimersByTime(201);
    expect(onTimeout).toHaveBeenCalledOnce();

    session.destroy();
    vi.useRealTimers();
  });

  it("does not call onTimeout after destroy", async () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const session = createVoiceLiveSession({ idleTimeoutMs: 500, onTimeout });
    session.destroy();

    vi.advanceTimersByTime(600);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
```

**Step 2: Run to confirm failure**

```bash
bunx vitest run src/gateway/voice-live-session.test.ts
```
Expected: `FAIL` — module not found

---

**Step 3: Write the implementation**

```typescript
// src/gateway/voice-live-session.ts

export type VoiceLiveSession = {
  onAudioReceived: () => void;
  destroy: () => void;
};

export function createVoiceLiveSession(opts: {
  idleTimeoutMs: number;
  onTimeout: () => void;
}): VoiceLiveSession {
  const { idleTimeoutMs, onTimeout } = opts;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let destroyed = false;

  function resetTimer() {
    if (destroyed) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      if (!destroyed) onTimeout();
    }, idleTimeoutMs);
  }

  resetTimer();

  return {
    onAudioReceived: () => resetTimer(),
    destroy: () => {
      destroyed = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
```

**Step 4: Run to confirm pass**

```bash
bunx vitest run src/gateway/voice-live-session.test.ts
```
Expected: all tests `PASS`

**Step 5: Commit**

```bash
scripts/committer "gateway: add voice live session idle-timeout helper" \
  src/gateway/voice-live-session.ts \
  src/gateway/voice-live-session.test.ts
```

---

## Task 3: Gemini Live proxy (gateway core)

The heart of the feature: bridges browser WebSocket ↔ Gemini Live API WebSocket.

**Files:**
- Create: `src/gateway/voice-live-proxy.ts`

> No unit test here — the proxy is thin I/O glue between two WS connections. It will be validated by the end-to-end smoke test in Task 9. Add integration tests as a follow-up if coverage requirements demand it.

---

**Step 1: Write the implementation**

```typescript
// src/gateway/voice-live-proxy.ts
import WebSocket from "ws";
import {
  FRAME,
  decodeFrame,
  encodeAudioFrame,
  encodeControlFrame,
} from "./voice-live-frames.js";
import { createVoiceLiveSession } from "./voice-live-session.js";

const GEMINI_LIVE_URL =
  "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

const IDLE_TIMEOUT_MS = 30_000;

type GeminiServerMessage = {
  setupComplete?: Record<string, never>;
  serverContent?: {
    modelTurn?: {
      parts?: Array<{
        inlineData?: { mimeType?: string; data?: string };
        text?: string;
      }>;
    };
    turnComplete?: boolean;
    outputTranscription?: { text?: string };
    inputTranscription?: { text?: string };
  };
};

function resolveGeminiApiKey(): string | null {
  return process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? null;
}

/**
 * Opens a Gemini Live API session and relays binary frames between the
 * browser WebSocket and the Gemini Live WebSocket.
 *
 * Call `start()` after constructing — it resolves when the session ends.
 */
export class VoiceLiveProxy {
  private readonly browser: WebSocket;
  private gemini: WebSocket | null = null;

  constructor(browserWs: WebSocket) {
    this.browser = browserWs;
  }

  start(): void {
    const apiKey = resolveGeminiApiKey();
    if (!apiKey) {
      this.sendError("No Gemini API key configured (GOOGLE_API_KEY / GEMINI_API_KEY)");
      this.browser.close();
      return;
    }

    const session = createVoiceLiveSession({
      idleTimeoutMs: IDLE_TIMEOUT_MS,
      onTimeout: () => {
        this.sendDone();
        this.close();
      },
    });

    const gemini = new WebSocket(`${GEMINI_LIVE_URL}?key=${encodeURIComponent(apiKey)}`);
    this.gemini = gemini;

    gemini.on("open", () => {
      // Send Gemini Live setup message.
      const setup = {
        setup: {
          model: "models/gemini-2.0-flash-live-001",
          generationConfig: {
            response_modalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Puck" },
              },
            },
          },
        },
      };
      gemini.send(JSON.stringify(setup));
    });

    gemini.on("message", (raw: Buffer | string) => {
      let msg: GeminiServerMessage;
      try {
        msg = JSON.parse(raw.toString()) as GeminiServerMessage;
      } catch {
        return;
      }

      // Setup handshake complete — tell browser we're ready.
      if (msg.setupComplete !== undefined) {
        this.browser.send(encodeControlFrame(FRAME.GW_READY, { type: "ready" }));
        return;
      }

      const sc = msg.serverContent;
      if (!sc) return;

      // Audio parts → relay as binary frames.
      if (sc.modelTurn?.parts) {
        for (const part of sc.modelTurn.parts) {
          if (part.inlineData?.data) {
            const pcm = Buffer.from(part.inlineData.data, "base64");
            this.browser.send(encodeAudioFrame(pcm, FRAME.GW_AUDIO));
          }
        }
      }

      // Transcripts → forward as control frames.
      if (sc.outputTranscription?.text) {
        this.browser.send(
          encodeControlFrame(FRAME.GW_TRANSCRIPT, {
            type: "transcript",
            role: "model",
            text: sc.outputTranscription.text,
          }),
        );
      }
      if (sc.inputTranscription?.text) {
        this.browser.send(
          encodeControlFrame(FRAME.GW_TRANSCRIPT, {
            type: "transcript",
            role: "user",
            text: sc.inputTranscription.text,
          }),
        );
      }

      if (sc.turnComplete) {
        // Turn complete — browser can expect more audio in next turn.
      }
    });

    gemini.on("error", (err) => {
      this.sendError(`Gemini connection error: ${err.message}`);
      session.destroy();
      this.close();
    });

    gemini.on("close", () => {
      this.sendDone();
      session.destroy();
      this.browser.close();
    });

    // Handle incoming frames from browser.
    this.browser.on("message", (raw: Buffer) => {
      const frame = decodeFrame(raw);
      if (!frame) return;

      if (frame.isAudio) {
        session.onAudioReceived();
        if (gemini.readyState === WebSocket.OPEN) {
          // Wrap PCM in Gemini realtimeInput JSON envelope.
          const input = {
            realtimeInput: {
              mediaChunks: [
                {
                  mimeType: "audio/pcm;rate=16000",
                  data: frame.audio.toString("base64"),
                },
              ],
            },
          };
          gemini.send(JSON.stringify(input));
        }
        return;
      }

      // Control frames from browser.
      const ctrl = frame.control as { type?: string };
      if (ctrl.type === "stop" || ctrl.type === "interrupt") {
        session.destroy();
        this.close();
      }
    });

    this.browser.on("close", () => {
      session.destroy();
      gemini.close();
    });

    this.browser.on("error", () => {
      session.destroy();
      gemini.close();
    });
  }

  private sendError(message: string): void {
    if (this.browser.readyState === WebSocket.OPEN) {
      this.browser.send(encodeControlFrame(FRAME.GW_ERROR, { type: "error", message }));
    }
  }

  private sendDone(): void {
    if (this.browser.readyState === WebSocket.OPEN) {
      this.browser.send(encodeControlFrame(FRAME.GW_DONE, { type: "done" }));
    }
  }

  private close(): void {
    this.gemini?.close();
    this.browser.close();
  }
}
```

**Step 2: Type-check**

```bash
pnpm tsgo
```
Expected: no errors on new file (fix any that appear)

**Step 3: Commit**

```bash
scripts/committer "gateway: add VoiceLiveProxy for Gemini Live audio relay" \
  src/gateway/voice-live-proxy.ts
```

---

## Task 4: HTTP upgrade route (gateway)

Register the `/voice/live` WebSocket upgrade endpoint on the gateway HTTP server.

**Files:**
- Create: `src/gateway/server-voice-live.ts`
- Modify: `src/gateway/server-http.ts`
- Modify: `src/gateway/server.impl.ts`

---

**Step 1: Write `server-voice-live.ts`**

```typescript
// src/gateway/server-voice-live.ts
import type { IncomingMessage, Server as HttpServer } from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { authorizeHttpGatewayConnect } from "./auth.js";
import type { ResolvedGatewayAuth } from "./auth.js";
import { getBearerToken } from "./http-utils.js";
import { VoiceLiveProxy } from "./voice-live-proxy.js";

export type VoiceLiveRouteOptions = {
  auth: ResolvedGatewayAuth;
  trustedProxies?: string[];
  allowRealIpFallback?: boolean;
};

export function attachVoiceLiveRoute(
  httpServer: HttpServer,
  opts: VoiceLiveRouteOptions,
): () => void {
  const wss = new WebSocketServer({ noServer: true });

  function handleUpgrade(req: IncomingMessage, socket: import("node:net").Socket, head: Buffer) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/voice/live") return;

    const token = getBearerToken(req) ?? url.searchParams.get("token") ?? undefined;

    void authorizeHttpGatewayConnect({
      auth: opts.auth,
      connectAuth: token ? { token, password: token } : null,
      req,
      trustedProxies: opts.trustedProxies ?? [],
      allowRealIpFallback: opts.allowRealIpFallback ?? false,
    }).then((authResult) => {
      if (!authResult.ok) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const proxy = new VoiceLiveProxy(ws);
        proxy.start();
      });
    });
  }

  httpServer.on("upgrade", handleUpgrade);

  return () => {
    httpServer.off("upgrade", handleUpgrade);
    wss.close();
  };
}
```

**Step 2: Register the route in `server-http.ts`**

Find the section in `src/gateway/server-http.ts` where the HTTP server is created and exported. Add the voice route after the server is created. Look for the function that returns or creates the HTTP server (search for `createHttpServer` or `createHttpsServer` calls).

Add this import at the top of `server-http.ts`:
```typescript
import { attachVoiceLiveRoute } from "./server-voice-live.js";
```

Then inside the function where the HTTP server is created (after `const server = createHttpServer(...)` or similar), add:
```typescript
attachVoiceLiveRoute(server, {
  auth: resolvedAuth,        // the already-resolved auth object in scope
  trustedProxies: trustedProxies ?? [],
  allowRealIpFallback: allowRealIpFallback ?? false,
});
```

> Read `src/gateway/server-http.ts` fully before editing to find the exact variable names for `resolvedAuth`, `trustedProxies`, and `allowRealIpFallback` in scope. Match the existing style exactly.

**Step 3: Type-check**

```bash
pnpm tsgo
```
Expected: no errors (fix any that appear)

**Step 4: Commit**

```bash
scripts/committer "gateway: register /voice/live WebSocket upgrade route" \
  src/gateway/server-voice-live.ts \
  src/gateway/server-http.ts
```

---

## Task 5: AudioWorklet processor (browser)

Runs in the browser's dedicated audio thread. Converts float32 mic samples to Int16 PCM and posts them to the main thread.

**Files:**
- Create: `ui/src/ui/audio/pcm-capture-worklet.ts`

> AudioWorklet processors cannot be unit-tested with Vitest (they require a real AudioContext). Validated by the end-to-end smoke test in Task 9.

---

**Step 1: Write the worklet**

```typescript
// ui/src/ui/audio/pcm-capture-worklet.ts
// This file is loaded as an AudioWorklet module — it runs in the audio thread,
// not the main thread. Do not import anything from the main UI.

const CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private buffer: Float32Array = new Float32Array(CHUNK_SAMPLES);
  private offset = 0;

  override process(inputs: Float32Array[][]): boolean {
    const input = inputs[0]?.[0]; // mono, first channel
    if (!input) return true;

    let i = 0;
    while (i < input.length) {
      const space = CHUNK_SAMPLES - this.offset;
      const toCopy = Math.min(space, input.length - i);
      this.buffer.set(input.subarray(i, i + toCopy), this.offset);
      this.offset += toCopy;
      i += toCopy;

      if (this.offset === CHUNK_SAMPLES) {
        // Convert float32 → int16.
        const int16 = new Int16Array(CHUNK_SAMPLES);
        for (let s = 0; s < CHUNK_SAMPLES; s++) {
          const clamped = Math.max(-1, Math.min(1, this.buffer[s]!));
          int16[s] = Math.round(clamped * 32767);
        }
        this.port.postMessage(int16.buffer, [int16.buffer]);
        this.buffer = new Float32Array(CHUNK_SAMPLES);
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor("pcm-capture-processor", PcmCaptureProcessor);
```

**Step 2: Commit**

```bash
scripts/committer "ui: add PCM capture AudioWorklet processor" \
  ui/src/ui/audio/pcm-capture-worklet.ts
```

---

## Task 6: Voice live controller (browser)

Manages the full browser-side voice session: mic access, AudioContext, WebSocket, PCM capture, audio playback.

**Files:**
- Create: `ui/src/ui/controllers/voice-live.ts`

---

**Step 1: Write the controller**

```typescript
// ui/src/ui/controllers/voice-live.ts
import { FRAME } from "../../../../src/gateway/voice-live-frames.js";

export type VoiceTranscript = {
  role: "user" | "model";
  text: string;
};

export type VoiceLiveCallbacks = {
  onReady: () => void;
  onTranscript: (t: VoiceTranscript) => void;
  onError: (message: string) => void;
  onDone: () => void;
  onAudioActivity: (active: boolean) => void;
};

export type VoiceLiveSession = {
  mute: () => void;
  unmute: () => void;
  stop: () => void;
};

const WORKLET_URL = new URL("../audio/pcm-capture-worklet.ts", import.meta.url).href;
const PLAYBACK_SAMPLE_RATE = 24_000;
const CAPTURE_SAMPLE_RATE = 16_000;

export async function openVoiceLiveSession(
  gatewayBaseUrl: string,
  token: string,
  sessionKey: string,
  callbacks: VoiceLiveCallbacks,
): Promise<VoiceLiveSession> {
  // 1. Mic access
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });

  // 2. AudioContext for capture at 16 kHz
  const captureCtx = new AudioContext({ sampleRate: CAPTURE_SAMPLE_RATE });
  await captureCtx.audioWorklet.addModule(WORKLET_URL);
  const source = captureCtx.createMediaStreamSource(stream);
  const worklet = new AudioWorkletNode(captureCtx, "pcm-capture-processor");
  source.connect(worklet);

  // 3. AudioContext for playback at 24 kHz
  const playCtx = new AudioContext({ sampleRate: PLAYBACK_SAMPLE_RATE });

  // 4. WebSocket connection
  const wsUrl = buildWsUrl(gatewayBaseUrl, token);
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";

  let muted = false;
  let closed = false;
  let retried = false;

  function sendBinary(buf: ArrayBuffer) {
    if (ws.readyState === WebSocket.OPEN) ws.send(buf);
  }

  // 5. Forward PCM chunks from worklet → WS
  worklet.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
    if (muted || closed) return;
    const pcm = new Uint8Array(e.data);
    const frame = new Uint8Array(1 + pcm.byteLength);
    frame[0] = FRAME.BROWSER_AUDIO;
    frame.set(pcm, 1);
    sendBinary(frame.buffer);
  };

  ws.onopen = () => {
    // Send start control frame
    const payload = { type: "start", sessionKey };
    const json = new TextEncoder().encode(JSON.stringify(payload));
    const frame = new Uint8Array(1 + json.byteLength);
    frame[0] = FRAME.BROWSER_START;
    frame.set(json, 1);
    sendBinary(frame.buffer);
  };

  ws.onmessage = (e: MessageEvent<ArrayBuffer>) => {
    const buf = new Uint8Array(e.data);
    if (buf.length === 0) return;
    const tag = buf[0]!;
    const payload = buf.slice(1);

    if (tag === FRAME.GW_AUDIO) {
      // Schedule audio playback
      schedulePlayback(playCtx, payload);
      callbacks.onAudioActivity(true);
      return;
    }

    const ctrl = JSON.parse(new TextDecoder().decode(payload)) as {
      type: string;
      message?: string;
      role?: string;
      text?: string;
    };

    switch (ctrl.type) {
      case "ready":
        callbacks.onReady();
        break;
      case "transcript":
        callbacks.onTranscript({ role: (ctrl.role ?? "model") as "user" | "model", text: ctrl.text ?? "" });
        break;
      case "error":
        callbacks.onError(ctrl.message ?? "Unknown error");
        cleanup();
        break;
      case "done":
        callbacks.onDone();
        cleanup();
        break;
    }
  };

  ws.onerror = () => {
    if (closed) return;
    if (!retried) {
      retried = true;
      setTimeout(() => {
        if (!closed) callbacks.onError("Connection lost");
        cleanup();
      }, 1500);
    }
  };

  ws.onclose = () => {
    if (!closed) cleanup();
  };

  function cleanup() {
    if (closed) return;
    closed = true;
    stream.getTracks().forEach((t) => t.stop());
    void captureCtx.close();
    void playCtx.close();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  }

  return {
    mute: () => { muted = true; },
    unmute: () => { muted = false; },
    stop: () => {
      const stopPayload = { type: "stop" };
      const json = new TextEncoder().encode(JSON.stringify(stopPayload));
      const frame = new Uint8Array(1 + json.byteLength);
      frame[0] = FRAME.BROWSER_STOP;
      frame.set(json, 1);
      sendBinary(frame.buffer);
      cleanup();
      callbacks.onDone();
    },
  };
}

// Queued PCM playback scheduler
let playbackTime = 0;
function schedulePlayback(ctx: AudioContext, pcm: Uint8Array): void {
  const samples = pcm.byteLength / 2; // Int16 = 2 bytes per sample
  const buffer = ctx.createBuffer(1, samples, PLAYBACK_SAMPLE_RATE);
  const channelData = buffer.getChannelData(0);
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  for (let i = 0; i < samples; i++) {
    channelData[i] = view.getInt16(i * 2, true) / 32768;
  }
  const source = ctx.createBufferSource();
  source.buffer = buffer;
  source.connect(ctx.destination);
  const now = ctx.currentTime;
  const startAt = Math.max(now + 0.05, playbackTime);
  source.start(startAt);
  playbackTime = startAt + buffer.duration;
}

function buildWsUrl(gatewayBaseUrl: string, token: string): string {
  const base = gatewayBaseUrl.replace(/^http/, "ws").replace(/\/$/, "");
  return `${base}/voice/live?token=${encodeURIComponent(token)}`;
}
```

**Step 2: Type-check**

```bash
pnpm tsgo
```
Expected: no errors (fix any that appear — the `FRAME` import crosses the src/ui boundary, which is already established by other UI files referencing `../../../src/...`)

**Step 3: Commit**

```bash
scripts/committer "ui: add voice live controller (AudioWorklet + WS + PCM playback)" \
  ui/src/ui/controllers/voice-live.ts
```

---

## Task 7: Voice overlay component (browser)

Lit Web Component that renders the voice modal UI.

**Files:**
- Create: `ui/src/ui/components/voice-overlay.ts`

---

**Step 1: Write the component**

```typescript
// ui/src/ui/components/voice-overlay.ts
import { LitElement, html, css } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";
import type { VoiceTranscript } from "../controllers/voice-live.ts";

export type VoiceStatus = "connecting" | "listening" | "speaking" | "muted" | "error";

@customElement("voice-overlay")
export class VoiceOverlay extends LitElement {
  @property({ type: String }) status: VoiceStatus = "connecting";
  @property({ type: String }) errorMessage = "";
  @property({ type: Array }) transcripts: VoiceTranscript[] = [];
  @property({ type: Boolean }) muted = false;

  static override styles = css`
    :host {
      position: fixed;
      inset: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgba(0, 0, 0, 0.55);
      z-index: 100;
    }
    .panel {
      background: var(--color-bg, #1a1a1a);
      border: 1px solid var(--color-border, #333);
      border-radius: 12px;
      width: min(480px, 92vw);
      display: flex;
      flex-direction: column;
      gap: 0;
      overflow: hidden;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 12px 16px;
      border-bottom: 1px solid var(--color-border, #333);
      font-weight: 600;
      font-size: 0.95rem;
    }
    .close-btn {
      background: none;
      border: none;
      cursor: pointer;
      color: var(--color-text, #eee);
      font-size: 0.85rem;
      padding: 4px 8px;
    }
    .visualizer {
      display: flex;
      align-items: center;
      justify-content: center;
      flex-direction: column;
      gap: 10px;
      padding: 28px 16px;
    }
    .pulse {
      width: 64px;
      height: 64px;
      border-radius: 50%;
      background: var(--color-accent, #4f8ef7);
      opacity: 0.85;
      animation: pulse 1.4s ease-in-out infinite;
    }
    .pulse.idle { animation-play-state: paused; opacity: 0.4; }
    @keyframes pulse {
      0%, 100% { transform: scale(1); }
      50% { transform: scale(1.18); }
    }
    .status-label {
      font-size: 0.9rem;
      color: var(--color-text-muted, #aaa);
    }
    .transcripts {
      max-height: 160px;
      overflow-y: auto;
      padding: 0 16px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 0.875rem;
    }
    .transcript-line { display: flex; gap: 6px; }
    .transcript-role { font-weight: 600; min-width: 32px; color: var(--color-accent, #4f8ef7); }
    .transcript-text { color: var(--color-text, #eee); }
    .footer {
      display: flex;
      gap: 10px;
      padding: 12px 16px;
      border-top: 1px solid var(--color-border, #333);
      justify-content: flex-end;
    }
    button {
      padding: 8px 16px;
      border-radius: 6px;
      border: 1px solid var(--color-border, #444);
      background: var(--color-btn-bg, #2a2a2a);
      color: var(--color-text, #eee);
      cursor: pointer;
      font-size: 0.875rem;
    }
    button:hover { background: var(--color-btn-hover, #383838); }
    button.end { border-color: #c53030; color: #fc8181; }
    .error-msg { color: #fc8181; font-size: 0.875rem; padding: 0 16px 12px; }
  `;

  private get statusLabel(): string {
    switch (this.status) {
      case "connecting": return "Connecting…";
      case "listening": return "Listening…";
      case "speaking": return "Speaking…";
      case "muted": return "Muted";
      case "error": return `Error: ${this.errorMessage}`;
    }
  }

  private handleMuteToggle() {
    this.dispatchEvent(new CustomEvent("toggle-mute", { bubbles: true, composed: true }));
  }

  private handleEnd() {
    this.dispatchEvent(new CustomEvent("end-session", { bubbles: true, composed: true }));
  }

  override render() {
    return html`
      <div class="panel">
        <div class="header">
          <span>🎤 Voice Chat</span>
          <button class="close-btn" @click=${this.handleEnd}>✕ End</button>
        </div>
        <div class="visualizer">
          <div class="pulse ${this.status === "listening" || this.status === "speaking" ? "" : "idle"}"></div>
          <span class="status-label">${this.statusLabel}</span>
        </div>
        ${this.status === "error"
          ? html`<div class="error-msg">${this.errorMessage}</div>`
          : ""}
        ${this.transcripts.length > 0
          ? html`
            <div class="transcripts">
              ${repeat(
                this.transcripts,
                (t, i) => i,
                (t) => html`
                  <div class="transcript-line">
                    <span class="transcript-role">${t.role === "user" ? "You" : "AI"}</span>
                    <span class="transcript-text">${t.text}</span>
                  </div>
                `,
              )}
            </div>`
          : ""}
        <div class="footer">
          <button @click=${this.handleMuteToggle}>
            ${this.muted ? "🔊 Unmute" : "🔇 Mute"}
          </button>
          <button class="end" @click=${this.handleEnd}>⏹ End session</button>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "voice-overlay": VoiceOverlay;
  }
}
```

**Step 2: Type-check**

```bash
pnpm tsgo
```
Expected: no errors

**Step 3: Commit**

```bash
scripts/committer "ui: add voice overlay Lit component" \
  ui/src/ui/components/voice-overlay.ts
```

---

## Task 8: Wire into the chat tab (browser)

Add the mic button to the input bar and render the overlay when active.

**Files:**
- Modify: `ui/src/ui/app-view-state.ts`
- Modify: `ui/src/ui/views/chat.ts`
- Modify: `ui/src/ui/app-render.ts`

---

**Step 1: Add voice state to `AppViewState`**

Open `ui/src/ui/app-view-state.ts`. Find the `AppViewState` type definition and add these three fields:

```typescript
// Voice live session state
voiceLiveActive: boolean;
voiceLiveMuted: boolean;
voiceLiveTranscripts: import("./controllers/voice-live.ts").VoiceTranscript[];
voiceLiveStatus: import("./components/voice-overlay.ts").VoiceStatus;
voiceLiveErrorMessage: string;
```

Also add the default values to wherever `AppViewState` is initialized (search for `voiceLiveActive` after adding — TypeScript will flag any missing initializations).

Default values:
```typescript
voiceLiveActive: false,
voiceLiveMuted: false,
voiceLiveTranscripts: [],
voiceLiveStatus: "connecting",
voiceLiveErrorMessage: "",
```

**Step 2: Add mic button to `views/chat.ts`**

Open `ui/src/ui/views/chat.ts`. Find the section that renders the chat input bar (look for `onSend`, `onDraftChange`, the textarea/input element, and the send button).

Add this import at the top of the file:
```typescript
import type { ChatVoiceHandlers } from "../app-chat.ts";
```

Add `onVoiceStart?: () => void` to the `ChatProps` type.

In the template where the send button is rendered, add the mic button immediately before it:
```typescript
html`
  <button
    class="mic-btn"
    title="Start voice conversation"
    ?disabled=${props.sending || Boolean(props.chatRunId)}
    @click=${props.onVoiceStart}
  >
    🎤
  </button>
`
```

> Read `ui/src/ui/views/chat.ts` from line 1 to understand the exact render function signature before editing. Match existing button patterns exactly.

**Step 3: Render the overlay in `app-render.ts`**

Open `ui/src/ui/app-render.ts`. Find the main render function (the one that returns the full app template).

Add this import at the top:
```typescript
import "../ui/components/voice-overlay.ts";
import { openVoiceLiveSession } from "./controllers/voice-live.ts";
import type { VoiceLiveSession } from "./controllers/voice-live.ts";
```

Add a module-level variable to hold the active session handle:
```typescript
let activeVoiceSession: VoiceLiveSession | null = null;
```

In the main render template, before the closing tag, add:
```typescript
${state.voiceLiveActive
  ? html`
    <voice-overlay
      .status=${state.voiceLiveStatus}
      .errorMessage=${state.voiceLiveErrorMessage}
      .transcripts=${state.voiceLiveTranscripts}
      .muted=${state.voiceLiveMuted}
      @toggle-mute=${() => {
        if (state.voiceLiveMuted) {
          activeVoiceSession?.unmute();
          state.voiceLiveMuted = false;
        } else {
          activeVoiceSession?.mute();
          state.voiceLiveMuted = true;
        }
      }}
      @end-session=${() => {
        activeVoiceSession?.stop();
        activeVoiceSession = null;
        state.voiceLiveActive = false;
        state.voiceLiveTranscripts = [];
      }}
    ></voice-overlay>`
  : nothing}
```

Wire the mic button's `onVoiceStart` handler in the chat props section of the render function:
```typescript
onVoiceStart: async () => {
  if (state.voiceLiveActive) return;
  state.voiceLiveActive = true;
  state.voiceLiveStatus = "connecting";
  state.voiceLiveTranscripts = [];
  state.voiceLiveErrorMessage = "";

  try {
    const gwUrl = resolveGatewayBaseUrl(); // use existing helper in scope
    const token = resolveGatewayToken();   // use existing helper in scope
    activeVoiceSession = await openVoiceLiveSession(
      gwUrl,
      token,
      state.sessionKey,
      {
        onReady: () => { state.voiceLiveStatus = "listening"; },
        onTranscript: (t) => {
          state.voiceLiveTranscripts = [...state.voiceLiveTranscripts, t];
          state.voiceLiveStatus = "listening";
        },
        onError: (msg) => {
          state.voiceLiveStatus = "error";
          state.voiceLiveErrorMessage = msg;
        },
        onDone: () => {
          activeVoiceSession = null;
          state.voiceLiveActive = false;
        },
        onAudioActivity: (active) => {
          state.voiceLiveStatus = active ? "speaking" : "listening";
        },
      },
    );
  } catch (err) {
    state.voiceLiveStatus = "error";
    state.voiceLiveErrorMessage = err instanceof Error ? err.message : String(err);
  }
},
```

> Read `app-render.ts` carefully to identify the existing helpers that resolve the gateway URL and token before editing. Do not introduce new patterns when existing ones are in scope.

**Step 4: Type-check**

```bash
pnpm tsgo
```
Expected: no errors (fix any that appear)

**Step 5: Build the UI**

```bash
cd ui && pnpm build
```
Expected: build succeeds with no errors

**Step 6: Commit**

```bash
scripts/committer "ui: wire voice overlay into chat tab" \
  ui/src/ui/app-view-state.ts \
  ui/src/ui/views/chat.ts \
  ui/src/ui/app-render.ts
```

---

## Task 9: End-to-end smoke test

**Prerequisites:**
- Gateway is running: `pnpm openclaw gateway run` (or your existing `gateway.cmd`)
- `GOOGLE_API_KEY` or `GEMINI_API_KEY` is set in env / `.env`
- Open `http://127.0.0.1:18789/` in Chrome or Edge (Firefox AudioWorklet support may vary)

**Checklist:**

1. Navigate to the **Chat** tab.
2. Confirm a 🎤 mic button appears in the input bar.
3. Click the mic button.
4. Browser prompts for microphone permission — **Allow**.
5. Voice overlay appears with status **Connecting…**.
6. Status changes to **Listening…** within ~2 seconds.
7. Say something ("Hello, what can you do?").
8. Status changes to **Speaking…** and you hear an audio reply.
9. Transcripts appear in the overlay panel.
10. Click **⏹ End session** — overlay closes cleanly.
11. Open browser DevTools → Network → WS tab. Confirm:
    - One WS connection to `/voice/live` opened and closed cleanly.
    - No console errors.
12. Check gateway logs (`tail -n 50 /tmp/openclaw-gateway.log` or equivalent) — no unhandled errors.

**If mic permission denied:**
- Overlay should show `Error: Microphone access denied` and close.

**If gateway API key missing:**
- Overlay should show `Error: No Gemini API key configured` immediately.

---

## Task 10: Final type-check and test run

```bash
pnpm tsgo && pnpm test
```

Expected:
- No type errors
- All existing tests pass (new code has unit tests for frames and session; proxy/UI tested by smoke test)

---

## Task 11: Wrap-up commit

```bash
scripts/committer "docs: add Gemini Live voice design and implementation plan" \
  docs/plans/2026-03-01-gemini-live-voice-design.md \
  docs/plans/2026-03-01-gemini-live-voice-plan.md
```
