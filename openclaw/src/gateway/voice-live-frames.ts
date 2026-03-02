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
