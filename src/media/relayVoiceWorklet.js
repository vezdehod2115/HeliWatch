// Self-contained module loaded on the Web Audio rendering thread.
const steps = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767];
const deltas = [-1,-1,-1,-1,2,4,6,8];
registerProcessor('heliwatch-relay-voice', class extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Int16Array(2561);
    this.generation = 0;
    this.waiting = false;
    this.reset();
    this.port.onmessage = ({ data }) => {
      if (data.ack) this.waiting = false;
      if (data.reset !== undefined) { this.generation = data.reset; this.reset(); }
    };
  }
  reset() { this.filled = 0; this.peak = 0; this.weight = 0; this.sum = 0; }
  encode() {
    const bytes = new Uint8Array(1284);
    let predictor = this.block[0], index = 0;
    new DataView(bytes.buffer).setInt16(0, predictor, true);
    for (let i = 1; i < this.block.length; i++) {
      const step = steps[index];
      let diff = this.block[i] - predictor, code = diff < 0 ? 8 : 0;
      diff = Math.abs(diff);
      if (diff >= step) { code |= 4; diff -= step; }
      if (diff >= (step >> 1)) { code |= 2; diff -= step >> 1; }
      if (diff >= (step >> 2)) code |= 1;
      bytes[4 + ((i - 1) >> 1)] |= code << ((i & 1) ? 0 : 4);
      let change = step >> 3;
      if (code & 4) change += step;
      if (code & 2) change += step >> 1;
      if (code & 1) change += step >> 2;
      predictor = Math.max(-32768, Math.min(32767, predictor + ((code & 8) ? -change : change)));
      index = Math.max(0, Math.min(88, index + deltas[code & 7]));
    }
    return bytes;
  }
  emit(sample) {
    this.block[this.filled++] = sample;
    this.peak = Math.max(this.peak, Math.abs(sample));
    if (this.filled !== this.block.length) return;
    if (this.peak >= 32 && !this.waiting) {
      const bytes = this.encode();
      this.waiting = true;
      this.port.postMessage({ bytes: bytes.buffer, at: currentTime, generation: this.generation }, [bytes.buffer]);
    }
    this.filled = 0; this.peak = 0;
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (input) for (const value of input) {
      const sample = Number.isFinite(value) ? value : 0;
      const remaining = sampleRate - this.weight;
      if (remaining > 8000) { this.weight += 8000; this.sum += sample * 8000; }
      else {
        const average = (this.sum + sample * remaining) / sampleRate;
        this.weight = 8000 - remaining;
        this.sum = sample * this.weight;
        this.emit(Math.max(-32768, Math.min(32767, Math.round(average * 32768))));
      }
    }
    return true;
  }
});
