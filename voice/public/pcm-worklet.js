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

    // Gentle 1st-order high-pass filter (~85 Hz) to strip fan hum / desk thumps
    // without touching human speech frequencies (100 Hz - 8 kHz) or clipping consonants.
    const fc = 85;
    const rc = 1 / (2 * Math.PI * fc);
    const dt = 1 / sampleRate;
    this.hpAlpha = rc / (rc + dt);
    this.hpPrevIn = 0;
    this.hpPrevOut = 0;
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || input.length === 0) return true;

    // Anti-aliased box-filter downsampling to 16 kHz Int16 PCM with gentle 85 Hz HPF.
    for (let i = 0; i < input.length; i++) {
      const raw = input[i];
      const s = this.hpAlpha * (this.hpPrevOut + raw - this.hpPrevIn);
      this.hpPrevIn = raw;
      this.hpPrevOut = s;

      this.rmsSumSq += s * s;
      this.rmsFrames += 1;

      this.acc += s;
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
