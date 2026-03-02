// This file is loaded as an AudioWorklet module — it runs in the audio thread,
// not the main thread. Do not import anything from the main UI.

// AudioWorklet runs in AudioWorkletGlobalScope, not window — declare its globals.
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  process(
    inputs: Float32Array[][],
    outputs: Float32Array[][],
    parameters: Record<string, Float32Array>,
  ): boolean;
}
declare function registerProcessor(
  name: string,
  processorCtor: new () => AudioWorkletProcessor,
): void;

const CHUNK_SAMPLES = 1600; // 100 ms at 16 kHz

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private buffer: Float32Array = new Float32Array(CHUNK_SAMPLES);
  private offset = 0;

  process(inputs: Float32Array[][]): boolean {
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
