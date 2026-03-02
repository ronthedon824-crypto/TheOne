import fs from "node:fs";
import path from "node:path";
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

/** Files read from the agent workspace to build the system instruction. */
const PERSONA_FILES = ["SOUL.md", "IDENTITY.md", "USER.md"] as const;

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

export type VoiceLiveProxyOptions = {
  /** Absolute path to the agent workspace (contains SOUL.md, IDENTITY.md, etc.). */
  workspace?: string;
  /** Optional explicit system instruction — overrides workspace file loading. */
  systemInstruction?: string;
};

function resolveGeminiApiKey(): string | null {
  return process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY ?? null;
}

/** Read persona files from the agent workspace and combine into a system instruction. */
function buildSystemInstructionFromWorkspace(workspace: string): string | null {
  const parts: string[] = [];
  for (const filename of PERSONA_FILES) {
    const filePath = path.join(workspace, filename);
    try {
      const content = fs.readFileSync(filePath, "utf-8").trim();
      if (content) {
        parts.push(content);
      }
    } catch {
      // File missing or unreadable — skip.
    }
  }
  if (parts.length === 0) return null;

  return [
    "You are the voice interface for this AI agent. Embody the identity and personality described below.",
    "Respond conversationally in voice — be concise, natural, and in-character.",
    "When the user gives you a task or instruction, acknowledge it and let them know you will handle it.",
    "",
    ...parts,
  ].join("\n");
}

/**
 * Opens a Gemini Live API session and relays binary frames between the
 * browser WebSocket and the Gemini Live WebSocket.
 *
 * Call `start()` after constructing — it runs until the session ends.
 */
export class VoiceLiveProxy {
  private readonly browser: WebSocket;
  private readonly opts: VoiceLiveProxyOptions;
  private gemini: WebSocket | null = null;

  constructor(browserWs: WebSocket, opts: VoiceLiveProxyOptions = {}) {
    this.browser = browserWs;
    this.opts = opts;
  }

  start(): void {
    const apiKey = resolveGeminiApiKey();
    if (!apiKey) {
      this.sendError("No Gemini API key configured (GOOGLE_API_KEY / GEMINI_API_KEY)");
      this.browser.close();
      return;
    }

    // Resolve agent personality for the voice session.
    const systemInstruction =
      this.opts.systemInstruction ??
      (this.opts.workspace ? buildSystemInstructionFromWorkspace(this.opts.workspace) : null);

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
      // Send Gemini Live setup message with agent personality.
      const setup: Record<string, unknown> = {
        setup: {
          model: "models/gemini-2.5-flash-native-audio-latest",
          generationConfig: {
            response_modalities: ["AUDIO"],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: "Puck" },
              },
            },
          },
          ...(systemInstruction
            ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
            : {}),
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
