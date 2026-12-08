import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LEVEL_INTERVAL_MS,
  SpeakingDetector,
  VoiceEngine,
  describeVoiceError,
  levelFromDb,
  rmsFromSamples,
  rmsToDb,
} from './voice';

/** RMS, соответствующий уровню в dBFS (для проверки порогов). */
function rmsForDb(db: number): number {
  return 10 ** (db / 20);
}

describe('уровень микрофона', () => {
  it('RMS считает среднее по сэмплам', () => {
    expect(rmsFromSamples(new Float32Array(0))).toBe(0);
    expect(rmsFromSamples(new Float32Array([1, -1, 1, -1]))).toBeCloseTo(1, 5);
    expect(rmsFromSamples(new Float32Array([0.5, 0.5]))).toBeCloseTo(0.5, 5);
  });

  it('dBFS ограничен снизу и не уходит в −∞', () => {
    expect(rmsToDb(0)).toBe(-80);
    expect(rmsToDb(1)).toBe(0);
    expect(rmsToDb(0.01)).toBeCloseTo(-40, 5);
  });

  it('уровень для полоски лежит в 0…1', () => {
    expect(levelFromDb(-80)).toBe(0);
    expect(levelFromDb(0)).toBe(1);
    expect(levelFromDb(-30)).toBeCloseTo(0.5, 5);
  });
});

describe('SpeakingDetector', () => {
  it('включается на −42 dBFS и держится в гистерезисе', () => {
    const detector = new SpeakingDetector();
    expect(detector.feed(rmsForDb(-60), 0).speaking).toBe(false);
    expect(detector.feed(rmsForDb(-30), 100).speaking).toBe(true);
    // Между порогами состояние не меняется: индикатор не мигает.
    expect(detector.feed(rmsForDb(-46), 200).speaking).toBe(true);
    expect(detector.feed(rmsForDb(-46), 900).speaking).toBe(true);
  });

  it('выключается после 600 мс тишины ниже −48 dBFS', () => {
    const detector = new SpeakingDetector();
    detector.feed(rmsForDb(-30), 0);
    expect(detector.feed(rmsForDb(-60), 100).speaking).toBe(true);
    expect(detector.feed(rmsForDb(-60), 400).speaking).toBe(true);
    expect(detector.feed(rmsForDb(-60), 800).speaking).toBe(false);
  });

  it('не засчитывает время в зоне гистерезиса как непрерывную тишину', () => {
    const detector = new SpeakingDetector();
    detector.feed(rmsForDb(-30), 0);
    detector.feed(rmsForDb(-60), 100);
    detector.feed(rmsForDb(-46), 500);
    expect(detector.feed(rmsForDb(-60), 800).speaking).toBe(true);
    expect(detector.feed(rmsForDb(-60), 1400).speaking).toBe(false);
  });

  it('учитывает начало тишины в момент 0', () => {
    const detector = new SpeakingDetector();
    detector.feed(rmsForDb(-30), 0);
    detector.feed(rmsForDb(-60), 0);
    expect(detector.feed(rmsForDb(-60), 600).speaking).toBe(false);
  });

  it('reset сбрасывает состояние', () => {
    const detector = new SpeakingDetector();
    detector.feed(rmsForDb(-30), 0);
    expect(detector.speaking).toBe(true);
    detector.reset();
    expect(detector.speaking).toBe(false);
  });
});

function voiceStream() {
  const track = Object.assign(new EventTarget(), {
    enabled: true,
    muted: false,
    readyState: 'live' as MediaStreamTrackState,
    stop: vi.fn(),
  });
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
  } as unknown as MediaStream;
  return { stream, track };
}

function installAudioContexts(fail = false) {
  const contexts: TestAudioContext[] = [];
  class TestAudioContext {
    state: AudioContextState = 'running';
    readonly source = { connect: vi.fn(), disconnect: vi.fn() };
    readonly analyser = {
      fftSize: 0,
      getFloatTimeDomainData: vi.fn((samples: Float32Array) => samples.fill(0.1)),
    };
    readonly resume = vi.fn(async () => undefined);
    readonly close = vi.fn(async () => undefined);

    constructor() {
      contexts.push(this);
    }

    createMediaStreamSource() {
      return this.source;
    }

    createAnalyser() {
      if (fail) throw new Error('Analyser unavailable');
      return this.analyser;
    }
  }
  vi.stubGlobal('AudioContext', TestAudioContext);
  return contexts;
}

describe('VoiceEngine', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('объединяет параллельные старты и не включает микрофон, если запросили mute до выдачи разрешения', async () => {
    vi.useFakeTimers();
    const contexts = installAudioContexts();
    const { stream, track } = voiceStream();
    let grant!: (stream: MediaStream) => void;
    const getUserMedia = vi.fn(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const onLocal = vi.fn();
    const engine = new VoiceEngine({ onLocal });

    const first = engine.start();
    const second = engine.start();
    engine.setMuted(true);
    expect(getUserMedia).toHaveBeenCalledOnce();
    grant(stream);
    await expect(Promise.all([first, second])).resolves.toEqual([stream, stream]);
    expect(engine.stream).toBe(stream);
    expect(track.enabled).toBe(false);
    expect(contexts).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(LEVEL_INTERVAL_MS);
    expect(onLocal).not.toHaveBeenCalled();

    engine.setMuted(false);
    expect(track.enabled).toBe(true);
    vi.advanceTimersByTime(LEVEL_INTERVAL_MS);
    expect(onLocal).toHaveBeenLastCalledWith(expect.objectContaining({ speaking: true }));
    engine.stop();
    engine.stop();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(contexts[0]?.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('останавливает захват при mute и заново запрашивает микрофон при unmute', async () => {
    vi.useFakeTimers();
    const contexts = installAudioContexts();
    const first = voiceStream();
    const second = voiceStream();
    const getUserMedia = vi.fn()
      .mockResolvedValueOnce(first.stream)
      .mockResolvedValueOnce(second.stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const engine = new VoiceEngine();

    await engine.start();
    expect(engine.active).toBe(true);
    engine.setMuted(true);
    expect(engine.active).toBe(false);
    expect(engine.stream).toBeNull();
    expect(first.track.stop).toHaveBeenCalledOnce();
    expect(contexts[0]?.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);

    engine.setMuted(false);
    await expect(engine.start()).resolves.toBe(second.stream);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(second.track.enabled).toBe(true);
    engine.stop();
  });

  it('позволяет повторить запрос разрешения после отказа', async () => {
    vi.stubGlobal('AudioContext', undefined);
    const { stream } = voiceStream();
    const getUserMedia = vi.fn()
      .mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
      .mockResolvedValueOnce(stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const engine = new VoiceEngine();

    await expect(engine.start()).rejects.toMatchObject({ name: 'NotAllowedError' });
    await expect(engine.start()).resolves.toBe(stream);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    engine.stop();
  });

  it('не оставляет микрофон включённым, если Android выдал разрешение после выхода', async () => {
    let grant!: (stream: MediaStream) => void;
    const { stream, track } = voiceStream();
    vi.stubGlobal('navigator', {
      mediaDevices: { getUserMedia: () => new Promise<MediaStream>((resolve) => { grant = resolve; }) },
    });
    const engine = new VoiceEngine();
    const starting = engine.start();
    engine.stop();
    grant(stream);
    await expect(starting).rejects.toMatchObject({ name: 'AbortError' });
    expect(track.stop).toHaveBeenCalledOnce();
    expect(engine.active).toBe(false);
  });

  it('освобождает закончившийся захват и позволяет взять новый микрофон', async () => {
    vi.useFakeTimers();
    const contexts = installAudioContexts();
    const old = voiceStream();
    const next = voiceStream();
    const getUserMedia = vi.fn().mockResolvedValueOnce(old.stream).mockResolvedValueOnce(next.stream);
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
    const onLocal = vi.fn();
    const onLocalEnded = vi.fn();
    const engine = new VoiceEngine({ onLocal, onLocalEnded });

    await engine.start();
    old.track.readyState = 'ended';
    old.track.dispatchEvent(new Event('ended'));
    expect(onLocalEnded).toHaveBeenCalledExactlyOnceWith(old.stream);
    expect(onLocal).toHaveBeenLastCalledWith({ speaking: false, level: 0, db: -80 });
    expect(engine.stream).toBeNull();
    expect(contexts[0]?.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await expect(engine.start()).resolves.toBe(next.stream);
    engine.stop();
    expect(onLocalEnded).toHaveBeenCalledTimes(1);
  });

  it('перевешивает анализ на новый поток того же пира и не останавливает чужие треки', () => {
    vi.useFakeTimers();
    const contexts = installAudioContexts();
    const first = voiceStream();
    const second = voiceStream();
    const onRemoteStream = vi.fn();
    const onRemote = vi.fn();
    const engine = new VoiceEngine({ onRemoteStream, onRemote });

    engine.attachRemote('peer', first.stream);
    engine.attachRemote('peer', first.stream);
    vi.advanceTimersByTime(LEVEL_INTERVAL_MS);
    expect(onRemote).toHaveBeenLastCalledWith('peer', expect.objectContaining({ speaking: true }));
    engine.attachRemote('peer', second.stream);
    expect(onRemote).toHaveBeenLastCalledWith('peer', { speaking: false, level: 0, db: -80 });
    expect(onRemoteStream.mock.calls).toEqual([['peer', first.stream], ['peer', second.stream]]);
    expect(contexts[0]?.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(LEVEL_INTERVAL_MS);
    expect(contexts[0]?.analyser.getFloatTimeDomainData).toHaveBeenCalledTimes(1);
    expect(contexts[1]?.analyser.getFloatTimeDomainData).toHaveBeenCalledTimes(1);

    second.track.muted = true;
    vi.advanceTimersByTime(LEVEL_INTERVAL_MS);
    expect(onRemote).toHaveBeenLastCalledWith('peer', { speaking: false, level: 0, db: -80 });
    expect(contexts[1]?.analyser.getFloatTimeDomainData).toHaveBeenCalledTimes(1);
    engine.detachRemote('peer');
    expect(contexts[1]?.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    expect(first.track.stop).not.toHaveBeenCalled();
    expect(second.track.stop).not.toHaveBeenCalled();
  });

  it('закрывает частично созданный AudioContext и не блокирует голос без анализатора', async () => {
    vi.useFakeTimers();
    const contexts = installAudioContexts(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { stream } = voiceStream();
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => stream } });
    const onRemoteStream = vi.fn();
    const engine = new VoiceEngine({ onRemoteStream });

    await expect(engine.start()).resolves.toBe(stream);
    engine.attachRemote('peer', stream);
    engine.attachRemote('peer', stream);
    expect(onRemoteStream).toHaveBeenCalledExactlyOnceWith('peer', stream);
    expect(contexts).toHaveLength(2);
    for (const ctx of contexts) {
      expect(ctx.source.disconnect).toHaveBeenCalledOnce();
      expect(ctx.close).toHaveBeenCalledOnce();
    }
    expect(vi.getTimerCount()).toBe(0);
    engine.stop();
  });
});

describe('describeVoiceError', () => {
  it('объясняет отказ в разрешении и занятый микрофон', () => {
    expect(describeVoiceError({ name: 'NotAllowedError' })).toContain('разрешите запись');
    expect(describeVoiceError({ name: 'NotFoundError' })).toContain('не найден микрофон');
    expect(describeVoiceError({ name: 'NotReadableError' })).toContain('занят');
    expect(describeVoiceError(new Error('boom'))).toContain('boom');
    expect(describeVoiceError(null)).toContain('Не удалось включить микрофон');
  });
});
