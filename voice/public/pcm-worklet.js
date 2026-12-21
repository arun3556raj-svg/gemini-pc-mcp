class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.remainder = 0;
    this.buffer = [];
    this.chunkSize = 1600; // 100 ms @ 16 kHz
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || input.length === 0) return true;

    // Simple energy calc for orb animation
    let sumSq = 0;
    for (let i = 0; i < input.length; i++) {
      sumSq += input[i] * input[i];
    }
    const rms = Math.sqrt(sumSq / input.length);

    // Downsample float32 mic audio to 16 kHz Int16 PCM
    let pos = this.remainder;
    while (pos < input.length) {
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = input[idx];
      const s1 = idx + 1 < input.length ? input[idx + 1] : s0;
      const sample = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
      this.buffer.push(sample < 0 ? sample * 0x8000 : sample * 0x7fff);
      pos += this.ratio;
    }
    this.remainder = pos - input.length;

    if (this.buffer.length >= this.chunkSize) {
      const out = new Int16Array(this.buffer.length);
      for (let i = 0; i < this.buffer.length; i++) {
        out[i] = this.buffer[i];
      }
      this.buffer = [];
      this.port.postMessage({ pcm: out.buffer, rms }, [out.buffer]);
    } else if (rms > 0.01) {
      this.port.postMessage({ rms });
    }

    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
