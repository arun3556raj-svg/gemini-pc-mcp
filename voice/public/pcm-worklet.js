class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.acc = 0;
    this.count = 0;
    this.phase = 0;
    this.buffer = [];
    this.chunkSize = 640; // 40 ms @ 16 kHz for crisp, low-latency streaming
    this.rmsFrames = 0;
    this.rmsSumSq = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || input.length === 0) return true;

    // Track mic energy for orb feedback
    for (let i = 0; i < input.length; i++) {
      const s = input[i];
      this.rmsSumSq += s * s;
    }
    this.rmsFrames += input.length;

    // Anti-aliased box-filter (window average) downsampling to 16 kHz Int16 PCM.
    // Preserves crisp consonants (t, s, ch, sh) when downsampling from 48 kHz / 44.1 kHz.
    for (let i = 0; i < input.length; i++) {
      this.acc += input[i];
      this.count += 1;
      this.phase += 1;
      if (this.phase >= this.ratio) {
        this.phase -= this.ratio;
        const avg = Math.max(-1, Math.min(1, this.acc / this.count));
        this.buffer.push(avg < 0 ? avg * 0x8000 : avg * 0x7fff);
        this.acc = 0;
        this.count = 0;
      }
    }

    if (this.buffer.length >= this.chunkSize) {
      const out = new Int16Array(this.buffer.length);
      for (let i = 0; i < this.buffer.length; i++) {
        out[i] = this.buffer[i];
      }
      this.buffer = [];
      const rms = this.rmsFrames > 0 ? Math.sqrt(this.rmsSumSq / this.rmsFrames) : 0;
      this.rmsFrames = 0;
      this.rmsSumSq = 0;
      this.port.postMessage({ pcm: out.buffer, rms }, [out.buffer]);
    }

    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
