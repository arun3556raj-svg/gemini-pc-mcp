class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.acc = 0;
    this.count = 0;
    this.phase = 0;
    this.buffer = [];
    this.chunkSize = 640; // 40 ms @ 16 kHz
    this.rmsFrames = 0;
    this.rmsSumSq = 0;

    // Adaptive RMS noise gate (prevents distant background noise from triggering Gemini VAD).
    this.noiseFloor = 0.004;
    this.gateOpen = false;
    this.hangChunks = 0;
    this.maxHangChunks = 16; // ~640 ms tail after voice drops below threshold
    this.preRoll = [];       // keeps last 4 chunks (~160 ms) so first consonants aren't clipped
    this.maxPreRoll = 4;
    this.gateMinOpen = 0.018;
    this.gateMultiplier = 3.2;
    this.loudStreak = 0;     // require 2 consecutive loud chunks (80 ms) to ignore clicks/bumps
  }

  emitChunk(int16Arr, rms) {
    this.port.postMessage({ pcm: int16Arr.buffer, rms, gateOpen: true }, [int16Arr.buffer]);
  }

  process(inputs) {
    const input = inputs[0]?.[0];
    if (!input || input.length === 0) return true;

    for (let i = 0; i < input.length; i++) {
      const s = input[i];
      this.rmsSumSq += s * s;
    }
    this.rmsFrames += input.length;

    // Anti-aliased box-filter downsampling to 16 kHz Int16 PCM.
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

      // Update ambient noise floor slowly when quiet (never while user is talking).
      if (!this.gateOpen && rms < this.noiseFloor * 2.5) {
        this.noiseFloor = this.noiseFloor * 0.96 + rms * 0.04;
      }
      const openThreshold = Math.max(this.gateMinOpen, this.noiseFloor * this.gateMultiplier);
      const closeThreshold = openThreshold * 0.62; // hysteresis prevents rapid fluttering

      if (!this.gateOpen) {
        if (rms >= openThreshold) {
          this.loudStreak += 1;
          if (this.loudStreak >= 2) {
            this.gateOpen = true;
            this.hangChunks = this.maxHangChunks;
            this.loudStreak = 0;
            // Flush pre-roll so opening syllable/consonant is preserved cleanly.
            for (const prev of this.preRoll) {
              this.emitChunk(prev, rms);
            }
            this.preRoll = [];
            this.emitChunk(out, rms);
            return true;
          }
        } else {
          this.loudStreak = 0;
        }
        // Keep short ring buffer of recent quiet chunks and DO NOT stream background noise.
        this.preRoll.push(out);
        if (this.preRoll.length > this.maxPreRoll) this.preRoll.shift();
        this.port.postMessage({ rms: 0, gateOpen: false });
      } else {
        if (rms >= closeThreshold) {
          this.hangChunks = this.maxHangChunks;
        } else {
          this.hangChunks -= 1;
        }
        this.emitChunk(out, rms);
        if (this.hangChunks <= 0) {
          this.gateOpen = false;
          this.preRoll = [];
          this.port.postMessage({ rms: 0, gateOpen: false, streamEnd: true });
        }
      }
    }

    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
