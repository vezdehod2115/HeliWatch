import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createRelayVoicePlayback,
  decodeRelayVoiceBlock,
  encodeRelayVoiceBlock,
  isRelayVoiceBlock,
  isRelayVoiceSupported,
  RELAY_VOICE_BYTES,
  startRelayVoiceCapture,
} from './relayVoice';

const SAMPLES = 2_561;
const RATE = 8_000;
const SECONDS = SAMPLES / RATE;
const FRAMES = 2_048;

function constantBlock(sample: number): Uint8Array {
  return encodeRelayVoiceBlock(new Int16Array(SAMPLES).fill(sample));
}

describe('relay voice IMA ADPCM', () => {
  it('encodes a fixed-size standard mono block with the predictor and low nibble first', () => {
    const pcm = new Int16Array(SAMPLES).fill(-4_660);
    pcm[1] = -4_649;
    pcm[2] = -4_651;
    const block = encodeRelayVoiceBlock(pcm);
    expect(block.byteLength).toBe(RELAY_VOICE_BYTES);
    expect(block.byteLength).toBeLessThanOrEqual(1_605);
    expect(4 * Math.ceil(block.byteLength / 3)).toBeLessThan(2_450);
    expect(SECONDS * 1_000).toBeGreaterThanOrEqual(320);
    expect(SECONDS * 1_000).toBeLessThanOrEqual(400);
    // Predictor −4,660, index 0, reserved 0, then codes 7 and 8.
    expect(Array.from(block.subarray(0, 5))).toEqual([0xcc, 0xed, 0, 0, 0x87]);
    expect(() => encodeRelayVoiceBlock(new Int16Array(SAMPLES - 1))).toThrow(RangeError);
  });

  it('decodes a reference vector from a Uint8Array view with a nonzero offset', () => {
    const padded = new Uint8Array(RELAY_VOICE_BYTES + 8).fill(255);
    const block = padded.subarray(3, 3 + RELAY_VOICE_BYTES);
    block.fill(0);
    block.set([0x34, 0x12, 0, 0, 0xf7, 0x18]);
    // Initial PCM 4660, then IMA step sizes 7, 16, 34, 31.
    expect(decodeRelayVoiceBlock(block)?.subarray(0, 5)).toEqual(
      Float32Array.from([4_660, 4_671, 4_641, 4_637, 4_647], (pcm) => pcm / 32_768),
    );
  });

  it('bounds extreme decoder samples and rejects malformed headers or sizes', () => {
    const block = new Uint8Array(RELAY_VOICE_BYTES);
    block.set([0xfc, 0x7f, 88, 0]);
    block.fill(0xff, 4);
    block[4] = 0xf7;
    const samples = decodeRelayVoiceBlock(block)!;
    expect(samples).toHaveLength(SAMPLES);
    expect(samples[1]).toBe(32_767 / 32_768);
    expect(samples[3]).toBe(-1);
    expect(samples.every((v) => v >= -1 && v <= 32_767 / 32_768)).toBe(true);
    const badIndex = block.slice();
    badIndex[2] = 89;
    const badReserved = block.slice();
    badReserved[3] = 1;
    for (const invalid of [block.subarray(1), new Uint8Array(RELAY_VOICE_BYTES + 1), badIndex, badReserved]) {
      expect(isRelayVoiceBlock(invalid)).toBe(false);
      expect(decodeRelayVoiceBlock(invalid)).toBeNull();
    }
    expect(isRelayVoiceBlock(new Int16Array(RELAY_VOICE_BYTES))).toBe(false);
    expect(isRelayVoiceBlock(null)).toBe(false);
  });

  it('round-trips a tone with bounded error, independent of preceding or lost blocks', () => {
    const pcm = Int16Array.from({ length: SAMPLES }, (_, i) =>
      Math.round(10_000 * Math.sin(i * 2 * Math.PI * 440 / RATE)),
    );
    const block = encodeRelayVoiceBlock(pcm);
    const independentlyDecoded = decodeRelayVoiceBlock(block)!;
    decodeRelayVoiceBlock(constantBlock(32_767));
    expect(encodeRelayVoiceBlock(pcm)).toEqual(block);
    expect(decodeRelayVoiceBlock(block)).toEqual(independentlyDecoded);
    const squaredError = independentlyDecoded.reduce((sum, v, i) => sum + (v - pcm[i]! / 32_768) ** 2, 0);
    expect(Math.sqrt(squaredError / SAMPLES)).toBeLessThan(0.025);
  });
});

class TestTrack extends EventTarget {
  enabled = true;
  muted = false;
  readyState: MediaStreamTrackState = 'live';
  stop = vi.fn();
}

function testStream(track = new TestTrack()): { stream: MediaStream; track: TestTrack } {
  const stream = { getTracks: () => [track], getAudioTracks: () => [track] } as unknown as MediaStream;
  return { stream, track };
}

function testNode() {
  return { connect: vi.fn(), disconnect: vi.fn() };
}

class TestBuffer {
  readonly samples: Float32Array;

  constructor(readonly length: number, readonly sampleRate: number) {
    this.samples = new Float32Array(length);
  }

  getChannelData(channel: number): Float32Array {
    if (channel !== 0) throw new Error('Only mono is supported');
    return this.samples;
  }
}

class TestBufferSource {
  connect = vi.fn();
  disconnect = vi.fn();
  start = vi.fn<(when: number) => void>();
  stop = vi.fn();
  buffer: TestBuffer | null = null;
  onended: (() => void) | null = null;
}

function installAudioContexts(options: {
  rate?: number;
  state?: AudioContextState;
  fail?: 'gain' | 'destination';
} = {}) {
  const contexts: TestAudioContext[] = [];

  class TestAudioContext extends EventTarget {
    readonly sampleRate = options.rate ?? 48_000;
    state = options.state ?? 'running' as AudioContextState;
    currentTime = 0;
    readonly destination = {};
    readonly input = testNode();
    readonly processor = { ...testNode(), onaudioprocess: null as ((event: AudioProcessingEvent) => void) | null };
    readonly gain = { ...testNode(), gain: { value: 1 } };
    readonly bufferSources: TestBufferSource[] = [];
    readonly streamDestinations: Array<ReturnType<typeof testStream> & ReturnType<typeof testNode>> = [];
    sourceStream: MediaStream | undefined;
    processorArgs: [number, number, number] | undefined;
    readonly resume = vi.fn(async () => {});
    readonly close = vi.fn(async () => { this.setState('closed'); });

    constructor() {
      super();
      contexts.push(this);
    }

    setState(state: AudioContextState): void {
      this.state = state;
      this.dispatchEvent(new Event('statechange'));
    }

    createMediaStreamSource(stream: MediaStream) {
      this.sourceStream = stream;
      return this.input;
    }

    createScriptProcessor(frames: number, inputs: number, outputs: number) {
      this.processorArgs = [frames, inputs, outputs];
      return this.processor;
    }

    createGain() {
      if (options.fail === 'gain') throw new Error('No gain node');
      return this.gain;
    }

    createMediaStreamDestination() {
      if (options.fail === 'destination') throw new Error('No stream destination');
      const node = { ...testStream(), ...testNode() };
      this.streamDestinations.push(node);
      return node;
    }

    createBuffer(channels: number, samples: number, sampleRate: number) {
      if (channels !== 1) throw new Error('Playback buffer must be mono');
      return new TestBuffer(samples, sampleRate);
    }

    createBufferSource() {
      const node = new TestBufferSource();
      this.bufferSources.push(node);
      return node;
    }

    feed(value: number | Float32Array, n = 1): void {
      const samples = value instanceof Float32Array ? value : new Float32Array(FRAMES).fill(value);
      for (let i = 0; i < n; i += 1) {
        this.currentTime += samples.length / this.sampleRate;
        this.processor.onaudioprocess?.({
          inputBuffer: { getChannelData: () => samples },
        } as unknown as AudioProcessingEvent);
      }
    }
  }

  vi.stubGlobal('AudioContext', TestAudioContext);
  return contexts;
}

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  vi.unstubAllGlobals();
});

function openCapture(stream: MediaStream, send: (data: Uint8Array) => void) {
  const capture = startRelayVoiceCapture(stream, send);
  closers.push(capture.close);
  return capture;
}

function openPlayback() {
  const playback = createRelayVoicePlayback();
  closers.push(playback.close);
  return playback;
}

describe('relay voice capture', () => {
  it('checks Web Audio support without asking for the microphone', () => {
    vi.stubGlobal('AudioContext', undefined);
    vi.stubGlobal('webkitAudioContext', undefined);
    expect(isRelayVoiceSupported()).toBe(false);
    expect(() => startRelayVoiceCapture(testStream().stream, vi.fn())).toThrow(Error);
    expect(() => createRelayVoicePlayback()).toThrow(Error);

    const contexts = installAudioContexts();
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    expect(isRelayVoiceSupported()).toBe(true);
    const { stream, track } = testStream();
    track.readyState = 'ended';
    expect(() => startRelayVoiceCapture(stream, vi.fn())).toThrow(Error);
    expect(contexts).toHaveLength(0);
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it('captures from the caller’s stream into a silent mono graph and never stops the borrowed track', () => {
    const contexts = installAudioContexts();
    const { stream, track } = testStream();
    const send = vi.fn<(frame: Uint8Array) => void>();
    const capture = openCapture(stream, send);
    const ctx = contexts[0]!;
    expect(ctx.sourceStream).toBe(stream);
    expect(ctx.processorArgs).toEqual([FRAMES, 1, 1]);
    expect(ctx.input.connect).toHaveBeenCalledExactlyOnceWith(ctx.processor);
    expect(ctx.processor.connect).toHaveBeenCalledExactlyOnceWith(ctx.gain);
    expect(ctx.gain.gain.value).toBe(0);
    expect(ctx.gain.connect).toHaveBeenCalledExactlyOnceWith(ctx.destination);

    ctx.feed(0.25, 7);
    expect(send).not.toHaveBeenCalled();
    ctx.feed(0.25);
    expect(send).toHaveBeenCalledOnce();
    expect(decodeRelayVoiceBlock(send.mock.calls[0]![0])?.[0]).toBe(0.25);
    capture.close();
    capture.close();
    expect(ctx.processor.onaudioprocess).toBeNull();
    expect(ctx.input.disconnect).toHaveBeenCalledOnce();
    expect(ctx.processor.disconnect).toHaveBeenCalledOnce();
    expect(ctx.gain.disconnect).toHaveBeenCalledOnce();
    expect(ctx.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });

  it('does not accumulate fractional resampling drift across many 44.1 kHz callbacks', () => {
    const rate = 44_100;
    const contexts = installAudioContexts({ rate });
    const send = vi.fn<(frame: Uint8Array) => void>();
    openCapture(testStream().stream, send);
    const ctx = contexts[0]!;
    const blocks = 40;
    const framesToBlock = Math.ceil(blocks * SAMPLES * rate / RATE);
    const callbacks = Math.ceil(framesToBlock / FRAMES);
    ctx.feed(0.125, callbacks - 1);
    expect(send).toHaveBeenCalledTimes(blocks - 1);
    ctx.feed(0.125);
    expect(send).toHaveBeenCalledTimes(blocks);
    expect(decodeRelayVoiceBlock(send.mock.lastCall![0])?.every((v) => v === 0.125)).toBe(true);
  });

  it('averages the input and skips only very quiet blocks, not a brief above-threshold sample', () => {
    const contexts = installAudioContexts();
    const send = vi.fn<(frame: Uint8Array) => void>();
    openCapture(testStream().stream, send);
    const ctx = contexts[0]!;
    // Equal alternating hardware samples should average close to silence.
    const cancelling = Float32Array.from({ length: FRAMES }, (_, i) => (i & 1) ? 0.25 : -0.25);
    ctx.feed(cancelling, 8);
    expect(send).not.toHaveBeenCalled();
    const onset = new Float32Array(FRAMES).fill(0.0001);
    onset.fill(0.002, 50, 62);
    ctx.feed(onset);
    ctx.feed(0.0001, 8);
    expect(send).toHaveBeenCalledOnce();
  });

  it.each(['disabled', 'muted', 'reset', 'stall'] as const)(
    'discards partial and buffered stale speech after %s',
    (interruption) => {
      const contexts = installAudioContexts();
      const { stream, track } = testStream();
      const send = vi.fn<(frame: Uint8Array) => void>();
      const capture = openCapture(stream, send);
      const ctx = contexts[0]!;
      ctx.feed(0.5, 6);
      expect(send).not.toHaveBeenCalled();

      if (interruption === 'disabled' || interruption === 'muted') {
        if (interruption === 'disabled') track.enabled = false;
        else {
          track.muted = true;
          track.dispatchEvent(new Event('mute'));
        }
        ctx.feed(0.5, 12);
        if (interruption === 'disabled') track.enabled = true;
        else {
          track.muted = false;
          track.dispatchEvent(new Event('unmute'));
          ctx.feed(0.5); // buffered before unmute
        }
      } else {
        if (interruption === 'reset') capture.reset();
        else ctx.currentTime += 1;
        ctx.feed(0.5); // buffered before reset or queued during the stall
      }
      ctx.feed(-2, 4);
      expect(send).not.toHaveBeenCalled();
      ctx.feed(-2, 6);
      expect(send).toHaveBeenCalledOnce();
      expect(decodeRelayVoiceBlock(send.mock.calls[0]![0])?.every((v) => v === -1)).toBe(true);

      track.readyState = 'ended';
      track.dispatchEvent(new Event('ended'));
      ctx.feed(0.5, 12);
      expect(send).toHaveBeenCalledOnce();
      expect(ctx.close).toHaveBeenCalledOnce();
      expect(track.stop).not.toHaveBeenCalled();
    },
  );

  it('honors reset invoked from inside the send callback', () => {
    const contexts = installAudioContexts();
    const send = vi.fn((_frame: Uint8Array) => capture.reset());
    const capture = openCapture(testStream().stream, send);
    const ctx = contexts[0]!;
    ctx.feed(0.5, 8);
    expect(send).toHaveBeenCalledOnce();
    ctx.feed(-0.25, 10);
    expect(send).toHaveBeenCalledTimes(2);
    expect(decodeRelayVoiceBlock(send.mock.lastCall![0])?.every((v) => v === -0.25)).toBe(true);
  });

  it('cleans up partially constructed capture graphs', () => {
    const contexts = installAudioContexts({ fail: 'gain' });
    const { stream, track } = testStream();
    expect(() => startRelayVoiceCapture(stream, vi.fn())).toThrow(
      expect.objectContaining({ cause: expect.any(Error) }),
    );
    expect(contexts[0]?.input.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]?.processor.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]?.close).toHaveBeenCalledOnce();
    expect(track.stop).not.toHaveBeenCalled();
  });
});

describe('relay voice playback', () => {
  it('plays validated blocks only into the per-remote MediaStream', () => {
    const contexts = installAudioContexts();
    const playback = openPlayback();
    const ctx = contexts[0]!;
    const output = ctx.streamDestinations[0]!;
    expect(playback.stream).toBe(output.stream);
    const bad = constantBlock(1);
    bad[3] = 1;
    playback.push(bad);
    expect(ctx.bufferSources).toHaveLength(0);

    playback.push(constantBlock(4_096));
    const source = ctx.bufferSources[0]!;
    expect(source.connect).toHaveBeenCalledExactlyOnceWith(output);
    expect(source.buffer).toMatchObject({ length: SAMPLES, sampleRate: RATE });
    expect(source.buffer?.samples.every((v) => v === 0.125)).toBe(true);
    expect(source.start).toHaveBeenCalledExactlyOnceWith(0.04);
    source.onended?.();
    expect(source.disconnect).toHaveBeenCalledOnce();
    playback.close();
    expect(source.stop).not.toHaveBeenCalled();
    expect(output.track.stop).toHaveBeenCalledOnce();
    expect(output.disconnect).toHaveBeenCalledOnce();
    expect(ctx.close).toHaveBeenCalledOnce();
  });

  it('keeps the latest pending block, drops bursts while playing, and restarts after gaps', () => {
    const contexts = installAudioContexts();
    const playback = openPlayback();
    const ctx = contexts[0]!;
    playback.push(constantBlock(700));
    playback.push(constantBlock(900));
    const [old, current] = ctx.bufferSources;
    expect(old?.stop).toHaveBeenCalledOnce();
    expect(current?.buffer?.samples[0]).toBe(900 / 32_768);
    expect(current?.start).toHaveBeenCalledExactlyOnceWith(0.04);

    ctx.currentTime = 0.05;
    for (let i = 0; i < 8; i += 1) playback.push(constantBlock(1_000));
    expect(ctx.bufferSources).toHaveLength(2);
    ctx.currentTime = 0.28;
    playback.push(constantBlock(1_100));
    expect(ctx.bufferSources[2]?.start).toHaveBeenCalledExactlyOnceWith(0.04 + SECONDS);
    playback.push(constantBlock(1_200));
    expect(ctx.bufferSources[2]?.stop).toHaveBeenCalledOnce();
    expect(ctx.bufferSources[3]?.start).toHaveBeenCalledExactlyOnceWith(0.04 + SECONDS);

    ctx.currentTime = 5;
    playback.push(constantBlock(1_300));
    expect(current?.disconnect).toHaveBeenCalledOnce();
    expect(ctx.bufferSources[3]?.disconnect).toHaveBeenCalledOnce();
    const latest = ctx.bufferSources[4]!;
    expect(latest.start).toHaveBeenCalledExactlyOnceWith(5.04);
    playback.close();
    playback.close();
    playback.push(constantBlock(1_400));
    expect(latest.stop).toHaveBeenCalledOnce();
    expect(ctx.bufferSources).toHaveLength(5);
  });

  it('bounds schedule lead and drops frames under sustained sender clock drift', () => {
    const contexts = installAudioContexts();
    const playback = openPlayback();
    const ctx = contexts[0]!;
    const block = constantBlock(2_000);
    for (let i = 0; i < 120; i += 1) {
      ctx.currentTime = i * (SECONDS - 0.004);
      const count = ctx.bufferSources.length;
      playback.push(block);
      if (ctx.bufferSources.length > count) {
        const lead = ctx.bufferSources[count]!.start.mock.calls[0]![0] - ctx.currentTime;
        expect(lead).toBeGreaterThan(0);
        expect(lead).toBeLessThanOrEqual(0.14);
      }
    }
    expect(ctx.bufferSources.length).toBeLessThan(120);
    expect(ctx.bufferSources.length).toBeGreaterThan(110);
  });

  it('drops while suspended, discards pre-suspend audio, and retries resume on activation', () => {
    const gestures = new EventTarget();
    vi.stubGlobal('window', gestures);
    const contexts = installAudioContexts({ state: 'suspended' });
    const playback = openPlayback();
    const ctx = contexts[0]!;
    const block = constantBlock(1_000);
    expect(ctx.resume).toHaveBeenCalledOnce();
    playback.push(block);
    expect(ctx.bufferSources).toHaveLength(0);
    gestures.dispatchEvent(new Event('pointerup'));
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    ctx.setState('running');
    gestures.dispatchEvent(new Event('keydown'));
    expect(ctx.resume).toHaveBeenCalledTimes(2);
    expect(ctx.bufferSources).toHaveLength(0);
    playback.push(block);
    ctx.setState('suspended');
    expect(ctx.bufferSources[0]?.stop).toHaveBeenCalledOnce();
    expect(ctx.bufferSources[0]?.disconnect).toHaveBeenCalledOnce();
    playback.push(block);
    ctx.setState('running');
    expect(ctx.bufferSources).toHaveLength(1);
    playback.push(block);
    expect(ctx.bufferSources[1]?.start).toHaveBeenCalledExactlyOnceWith(0.04);
    ctx.setState('suspended');
    playback.close();
    gestures.dispatchEvent(new Event('pointerup'));
    expect(ctx.resume).toHaveBeenCalledTimes(2);
  });

  it('isolates per-peer streams while sharing and releasing the playback context', () => {
    const contexts = installAudioContexts();
    const a = openPlayback();
    const b = openPlayback();
    expect(contexts).toHaveLength(1);
    const ctx = contexts[0]!;
    expect(a.stream).not.toBe(b.stream);
    a.push(constantBlock(2_000));
    b.push(constantBlock(3_000));
    a.close();
    expect(ctx.bufferSources[0]?.stop).toHaveBeenCalledOnce();
    expect(ctx.bufferSources[1]?.stop).not.toHaveBeenCalled();
    expect(ctx.streamDestinations[0]?.track.stop).toHaveBeenCalledOnce();
    expect(ctx.streamDestinations[1]?.track.stop).not.toHaveBeenCalled();
    expect(ctx.close).not.toHaveBeenCalled();
    b.close();
    expect(ctx.streamDestinations[1]?.track.stop).toHaveBeenCalledOnce();
    expect(ctx.close).toHaveBeenCalledOnce();
    openPlayback();
    expect(contexts).toHaveLength(2);
  });

  it('releases a playback context when stream destination creation fails', () => {
    const contexts = installAudioContexts({ fail: 'destination' });
    expect(() => createRelayVoicePlayback()).toThrow(
      expect.objectContaining({ cause: expect.any(Error) }),
    );
    expect(contexts[0]?.close).toHaveBeenCalledOnce();
  });
});
