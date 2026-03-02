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

const WORKLET_URL = new URL("../audio/pcm-capture-worklet.js", import.meta.url).href;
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
    mute: () => {
      muted = true;
    },
    unmute: () => {
      muted = false;
    },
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

// Queued PCM playback scheduler — schedules each chunk at a precise future time
// so chunks play back-to-back without gaps or overlap.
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
