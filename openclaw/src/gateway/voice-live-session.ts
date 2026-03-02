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
