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
    expect(new Uint8Array(result.slice(1))).toEqual(pcm);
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
    expect(decoded?.tag).toBe(FRAME.BROWSER_AUDIO);
    expect(decoded?.isAudio).toBe(true);
    if (decoded?.isAudio) {
      expect(decoded.audio).toEqual(Buffer.from(pcm));
    }
  });

  it("returns tag and parsed JSON for control frames", () => {
    const encoded = encodeControlFrame(FRAME.BROWSER_START, {
      type: "start",
      sessionKey: "abc",
    });
    const decoded = decodeFrame(Buffer.from(encoded));
    expect(decoded?.tag).toBe(FRAME.BROWSER_START);
    expect(decoded?.isAudio).toBe(false);
    if (decoded && !decoded.isAudio) {
      expect(decoded.control).toEqual({ type: "start", sessionKey: "abc" });
    }
  });

  it("returns null for empty buffer", () => {
    expect(decodeFrame(Buffer.alloc(0))).toBeNull();
  });
});
