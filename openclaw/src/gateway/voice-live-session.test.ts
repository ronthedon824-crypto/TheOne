// src/gateway/voice-live-session.test.ts
import { describe, expect, it, vi } from "vitest";
import { createVoiceLiveSession } from "./voice-live-session.js";

describe("createVoiceLiveSession", () => {
  it("calls onTimeout after idle period with no audio", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const session = createVoiceLiveSession({ idleTimeoutMs: 1000, onTimeout });

    vi.advanceTimersByTime(1001);
    expect(onTimeout).toHaveBeenCalledOnce();

    session.destroy();
    vi.useRealTimers();
  });

  it("resets idle timer on audio received", () => {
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

  it("does not call onTimeout after destroy", () => {
    vi.useFakeTimers();
    const onTimeout = vi.fn();
    const session = createVoiceLiveSession({ idleTimeoutMs: 500, onTimeout });
    session.destroy();

    vi.advanceTimersByTime(600);
    expect(onTimeout).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});
