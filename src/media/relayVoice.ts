import workletSource from './relayVoiceWorklet.js?raw';

const SAMPLE_RATE = 8_000;
const HEADER_BYTES = 4;
// Mono IMA ADPCM (WAV block layout): one PCM predictor sample, then two
// deltas per byte, low nibble first. 2,561 samples = 320.125 ms at 8 kHz.
export const RELAY_VOICE_BYTES = 1_284;
const BLOCK_SAMPLES = 1 + (RELAY_VOICE_BYTES - HEADER_BYTES) * 2;
const BLOCK_SECONDS = BLOCK_SAMPLES / SAMPLE_RATE;
const IMA_MAX_INDEX = 88;
const IMA_INDEX_DELTA = [-1, -1, -1, -1, 2, 4, 6, 8];
const IMA_STEP = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024,
  3327, 3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493,
  10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623,
  27086, 29794, 32767,
];

export function isRelayVoiceBlock(data: unknown): data is Uint8Array {
  return data instanceof Uint8Array && data.byteLength === RELAY_VOICE_BYTES &&
    data[2]! <= IMA_MAX_INDEX && data[3] === 0;
}

function pcm16(value: number): number {
  return Math.max(-32_768, Math.min(32_767, value));
}

function imaPredict(predictor: number, step: number, code: number): number {
  let diff = step >> 3;
  if (code & 4) diff += step;
  if (code & 2) diff += step >> 1;
  if (code & 1) diff += step >> 2;
  return pcm16(predictor + ((code & 8) ? -diff : diff));
}

function imaIndex(index: number, code: number): number {
  return Math.max(0, Math.min(IMA_MAX_INDEX, index + IMA_INDEX_DELTA[code & 7]!));
}

/** Encode exactly one block of signed 16-bit PCM. No state carries across blocks. */
export function encodeRelayVoiceBlock(samples: Int16Array): Uint8Array {
  if (samples.length !== BLOCK_SAMPLES) throw new RangeError('Invalid relay voice sample count');
  const data = new Uint8Array(RELAY_VOICE_BYTES);
  let predictor = samples[0]!;
  let index = 0;
  new DataView(data.buffer).setInt16(0, predictor, true);
  // Step index and reserved header bytes start at zero.
  for (let i = 1; i < BLOCK_SAMPLES; i += 1) {
    const step = IMA_STEP[index]!;
    let diff = samples[i]! - predictor;
    let code = diff < 0 ? 8 : 0;
    diff = Math.abs(diff);
    if (diff >= step) {
      code |= 4;
      diff -= step;
    }
    if (diff >= (step >> 1)) {
      code |= 2;
      diff -= step >> 1;
    }
    if (diff >= (step >> 2)) code |= 1;
    const offset = HEADER_BYTES + ((i - 1) >> 1);
    data[offset] = data[offset]! | (code << ((i & 1) ? 0 : 4));
    predictor = imaPredict(predictor, step, code);
    index = imaIndex(index, code);
  }
  return data;
}

function decodeInto(data: Uint8Array, output: Float32Array): void {
  let predictor = new DataView(data.buffer, data.byteOffset, data.byteLength).getInt16(0, true);
  let index = data[2]!;
  output[0] = predictor / 32_768;
  for (let i = 1; i < BLOCK_SAMPLES; i += 1) {
    const byte = data[HEADER_BYTES + ((i - 1) >> 1)]!;
    const code = (i & 1) ? byte & 15 : byte >> 4;
    predictor = imaPredict(predictor, IMA_STEP[index]!, code);
    index = imaIndex(index, code);
    output[i] = predictor / 32_768;
  }
}

/** Validate and decode one block to mono Web Audio samples, or return null. */
export function decodeRelayVoiceBlock(data: Uint8Array): Float32Array | null {
  if (!isRelayVoiceBlock(data)) return null;
  const output = new Float32Array(BLOCK_SAMPLES);
  decodeInto(data, output);
  return output;
}

/** Box-average over each output sample interval. Carry fractional phase and
 * partial averages across callbacks, including at 44.1 kHz. */
class VoiceDownsampler {
  private weight = 0;
  private sum = 0;

  constructor(private readonly inputRate: number) {
    if (!Number.isFinite(inputRate) || inputRate < SAMPLE_RATE) {
      throw new RangeError('Invalid relay voice input sample rate');
    }
  }

  reset(): void {
    this.weight = 0;
    this.sum = 0;
  }

  push(input: Float32Array, emit: (sample: number) => void): void {
    for (const value of input) {
      const sample = Number.isFinite(value) ? value : 0;
      const remaining = this.inputRate - this.weight;
      if (remaining > SAMPLE_RATE) {
        this.weight += SAMPLE_RATE;
        this.sum += sample * SAMPLE_RATE;
      } else {
        const average = (this.sum + sample * remaining) / this.inputRate;
        this.weight = SAMPLE_RATE - remaining;
        this.sum = sample * this.weight;
        emit(pcm16(Math.round(average * 32_768)));
      }
    }
  }
}

type AudioContextConstructor = typeof AudioContext;

function audioContextConstructor(): AudioContextConstructor | undefined {
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: AudioContextConstructor };
  const ctor = scope.AudioContext ?? scope.webkitAudioContext;
  const proto = ctor?.prototype;
  return typeof proto?.createScriptProcessor === 'function' &&
    typeof proto.createMediaStreamSource === 'function' &&
    typeof proto.createMediaStreamDestination === 'function' ? ctor : undefined;
}

export function isRelayVoiceSupported(): boolean {
  return audioContextConstructor() !== undefined;
}

function requireAudioContext(): AudioContextConstructor {
  const ctor = audioContextConstructor();
  if (!ctor) throw new Error('Этот WebView не поддерживает голос через ретранслятор');
  return ctor;
}

function disconnect(node?: AudioNode): void {
  try { node?.disconnect(); } catch { /* Already disconnected. */ }
}

function closeContext(context?: AudioContext): void {
  if (context && context.state !== 'closed') void context.close().catch(() => undefined);
}

/** The Android host allows gesture-free playback. Retry on activation in
 * regular browsers that leave resume() pending until a gesture. */
function watchContext(context: AudioContext, inactive: () => void): () => void {
  const gestures = typeof window === 'undefined' ? undefined : window;
  let listening = false;
  const resume = () => {
    if (context.state !== 'running' && context.state !== 'closed') {
      void context.resume().catch(() => undefined);
    }
  };
  const removeGestureListeners = () => {
    if (!listening) return;
    listening = false;
    gestures?.removeEventListener('pointerup', resume, true);
    gestures?.removeEventListener('keydown', resume, true);
  };
  const stateChanged = () => {
    if (context.state !== 'running') inactive();
    if (context.state === 'running' || context.state === 'closed') {
      removeGestureListeners();
    } else if (gestures && !listening) {
      listening = true;
      gestures.addEventListener('pointerup', resume, true);
      gestures.addEventListener('keydown', resume, true);
    }
  };
  const unwatch = () => {
    context.removeEventListener('statechange', stateChanged);
    removeGestureListeners();
  };
  try {
    context.addEventListener('statechange', stateChanged);
    stateChanged();
    resume();
    return unwatch;
  } catch (error) {
    unwatch();
    throw error;
  }
}

const PROCESSOR_FRAMES = 2_048;
// Peak, not block RMS: let even brief sounds through above ~−60 dBFS.
const QUIET_PEAK = 32;

/** Borrow one live audio track; the owner controls enabled/stop. Call reset()
 * at PTT/transport transitions to discard audio from the previous state. */
export function startRelayVoiceCapture(
  stream: MediaStream,
  send: (data: Uint8Array) => void,
): { close(): void; reset(): void } {
  const Ctor = requireAudioContext();
  const tracks = stream.getAudioTracks();
  const track = tracks.find((item) => item.readyState === 'live');
  if (!track) throw new Error('Нет активного звукового трека для голоса через ретранслятор');

  let context: AudioContext | undefined;
  let input: MediaStreamAudioSourceNode | undefined;
  let processor: ScriptProcessorNode | undefined;
  let worklet: AudioWorkletNode | undefined;
  let generation = 0;
  let silentOutput: GainNode | undefined;
  let unwatch: (() => void) | undefined;
  let reset = () => {};
  let closed = false;
  const close = () => {
    if (closed) return;
    reset();
    closed = true;
    unwatch?.();
    track.removeEventListener('mute', reset);
    track.removeEventListener('unmute', reset);
    track.removeEventListener('ended', close);
    if (processor) processor.onaudioprocess = null;
    if (worklet) { worklet.port.onmessage = null; worklet.port.close(); }
    disconnect(input);
    disconnect(processor);
    disconnect(worklet);
    disconnect(silentOutput);
    closeContext(context);
  };

  try {
    const ctx = context = new Ctor();
    const downsampler = new VoiceDownsampler(ctx.sampleRate);
    // A MediaStreamAudioSourceNode chooses one audio track by ID. Isolate the
    // chosen live track if there is more than one, so the mute check matches it.
    input = ctx.createMediaStreamSource(tracks.length === 1 ? stream : new MediaStream([track]));
    // Start the compatibility fallback while the rendering-thread module loads.
    // The zero-gain connection keeps it pulled without sidetone.
    processor = ctx.createScriptProcessor(PROCESSOR_FRAMES, 1, 1);
    silentOutput = ctx.createGain();
    silentOutput.gain.value = 0;
    const period = PROCESSOR_FRAMES / ctx.sampleRate;
    const maxGap = Math.max(0.12, 2.5 * period);
    const block = new Int16Array(BLOCK_SAMPLES);
    let filled = 0;
    let peak = 0;
    let discardBefore = 0;
    let lastAudioAt = ctx.currentTime;
    let lastWallAt = performance.now() / 1_000;
    reset = () => {
      if (closed) return;
      generation++;
      worklet?.port.postMessage({ reset: generation });
      downsampler.reset();
      filled = 0;
      peak = 0;
      lastAudioAt = ctx.currentTime;
      lastWallAt = performance.now() / 1_000;
      // A ScriptProcessor has double-buffered input; allow pre-reset audio
      // in those buffers to pass before admitting it to a new block.
      discardBefore = lastAudioAt + 2 * period;
    };
    const capturing = () => !closed && ctx.state === 'running' &&
      track.readyState === 'live' && track.enabled && !track.muted;
    processor.onaudioprocess = (event) => {
      if (closed) return;
      if (track.readyState !== 'live') {
        close();
        return;
      }
      if (!capturing()) {
        reset();
        return;
      }
      const now = ctx.currentTime;
      const wallNow = performance.now() / 1_000;
      // Chromium measures event.playbackTime at JS dispatch, not at capture.
      // A long callback gap means queued input can't be assumed contiguous.
      if (now - lastAudioAt > maxGap || wallNow - lastWallAt > maxGap) reset();
      lastAudioAt = now;
      lastWallAt = wallNow;
      if (now < discardBefore) return;

      // A processor callback contains fewer samples than a block, even at
      // 8 kHz. Finish the callback's input before send can re-enter reset().
      let frame: Uint8Array | undefined;
      downsampler.push(event.inputBuffer.getChannelData(0), (sample) => {
        block[filled++] = sample;
        peak = Math.max(peak, Math.abs(sample));
        if (filled !== BLOCK_SAMPLES) return;
        if (peak >= QUIET_PEAK) frame = encodeRelayVoiceBlock(block);
        filled = 0;
        peak = 0;
      });
      if (frame && capturing()) {
        try {
          send(frame);
        } catch {
          // The transport owns its errors. Never retain a block to retry it.
        }
      }
    };
    track.addEventListener('mute', reset);
    track.addEventListener('unmute', reset);
    track.addEventListener('ended', close);
    unwatch = watchContext(ctx, reset);
    input.connect(processor);
    processor.connect(silentOutput);
    silentOutput.connect(ctx.destination);
    // Keep the proven fallback running until the module is actually available on this origin.
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      const module = new Blob([workletSource], { type: 'text/javascript' });
      const url = URL.createObjectURL(module);
      void ctx.audioWorklet.addModule(url).then(() => {
        if (closed) return;
        const node = new AudioWorkletNode(ctx, 'heliwatch-relay-voice');
        worklet = node;
        node.port.onmessage = ({ data }) => {
          node.port.postMessage({ ack: true });
          if (data.generation !== generation || ctx.currentTime - data.at > .2 || !capturing()) return;
          const bytes = new Uint8Array(data.bytes);
          if (isRelayVoiceBlock(bytes)) {
            try { send(bytes); } catch { /* Never retain audio for retry. */ }
          }
        };
        reset();
        input!.connect(node);
        node.connect(silentOutput!);
        input!.disconnect(processor!);
        processor!.onaudioprocess = null;
        disconnect(processor);
      }).catch(() => { /* ScriptProcessor remains available on incompatible WebViews. */ })
        .finally(() => URL.revokeObjectURL(url));
    }
    return { reset, close };
  } catch (error) {
    close();
    throw new Error('Не удалось начать захват голоса через ретранслятор', { cause: error });
  }
}

interface PlaybackContext {
  context: AudioContext;
  cancelStreams: Set<() => void>;
  unwatch: () => void;
}

// Use one Web Audio device/context for listeners, but a separate destination
// and scheduling state per remote so volume, ducking and cleanup stay independent.
let playbackContext: PlaybackContext | undefined;

function openPlaybackContext(Ctor: AudioContextConstructor): PlaybackContext {
  if (playbackContext && playbackContext.context.state !== 'closed') return playbackContext;
  const context = new Ctor();
  const cancelStreams = new Set<() => void>();
  try {
    const unwatch = watchContext(context, () => {
      for (const cancel of cancelStreams) cancel();
    });
    return playbackContext = { context, cancelStreams, unwatch };
  } catch (error) {
    closeContext(context);
    throw error;
  }
}

const PLAYBACK_PREROLL = 0.04;
const PLAYBACK_MIN_LEAD = 0.005;
const PLAYBACK_MAX_LEAD = 0.14;

interface ScheduledBlock {
  source: AudioBufferSourceNode;
  startsAt: number;
  endsAt: number;
}

/** Root supplies authenticated, fresh blocks in increasing sequence order. */
export function createRelayVoicePlayback(): { stream: MediaStream; push(data: Uint8Array): void; close(): void } {
  const Ctor = requireAudioContext();
  let owner: PlaybackContext | undefined;
  let destination: MediaStreamAudioDestinationNode | undefined;
  let closed = false;
  const scheduled = new Set<ScheduledBlock>();
  const discard = (block: ScheduledBlock, stop: boolean) => {
    scheduled.delete(block);
    block.source.onended = null;
    if (stop) {
      try { block.source.stop(); } catch { /* Already stopped. */ }
    }
    disconnect(block.source);
  };
  const cancel = () => {
    for (const block of scheduled) discard(block, true);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    cancel();
    for (const track of destination?.stream.getTracks() ?? []) track.stop();
    disconnect(destination);
    if (owner) {
      owner.cancelStreams.delete(cancel);
      if (owner.cancelStreams.size === 0) {
        if (playbackContext === owner) playbackContext = undefined;
        owner.unwatch();
        closeContext(owner.context);
      }
    }
  };

  try {
    owner = openPlaybackContext(Ctor);
    const { context } = owner;
    const output = destination = context.createMediaStreamDestination();
    owner.cancelStreams.add(cancel);
    const push = (data: Uint8Array) => {
      if (closed || !isRelayVoiceBlock(data)) return;
      if (context.state !== 'running') {
        cancel();
        return;
      }
      const now = context.currentTime;
      let nextAt = now + PLAYBACK_PREROLL;
      let pending: ScheduledBlock | undefined;
      for (const block of scheduled) {
        if (block.endsAt <= now) discard(block, false);
        else if (block.startsAt > now + PLAYBACK_MIN_LEAD) pending = block;
        else if (block.endsAt >= now + PLAYBACK_MIN_LEAD) nextAt = block.endsAt;
      }
      // At most one playing block and one not-yet-playing block. Prefer the
      // newest on bursts, and drop rather than increase latency when behind.
      const startsAt = pending?.startsAt ?? nextAt;
      if (startsAt - now > PLAYBACK_MAX_LEAD) return;
      let source: AudioBufferSourceNode | undefined;
      try {
        const buffer = context.createBuffer(1, BLOCK_SAMPLES, SAMPLE_RATE);
        decodeInto(data, buffer.getChannelData(0));
        source = context.createBufferSource();
        source.buffer = buffer;
        source.connect(output);
        const block = { source, startsAt, endsAt: startsAt + BLOCK_SECONDS };
        source.onended = () => discard(block, false);
        source.start(startsAt);
        if (pending) discard(pending, true);
        scheduled.add(block);
      } catch {
        if (source) source.onended = null;
        disconnect(source);
      }
    };
    return { stream: output.stream, push, close };
  } catch (error) {
    close();
    throw new Error('Не удалось включить голос через ретранслятор', { cause: error });
  }
}
