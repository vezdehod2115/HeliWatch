import { describe, expect, it } from 'vitest';
import { CommandRateLimiter, planCorrection } from './sync';
import type { PlaybackSample, PlaybackState } from './protocol';

const local = (overrides: Partial<PlaybackSample> = {}): PlaybackSample => ({
  playing: true,
  time: 10,
  rate: 1,
  duration: 100,
  ...overrides,
});

const remote = (overrides: Partial<PlaybackState> = {}): PlaybackState => ({
  playing: true,
  t: 10,
  rate: 1,
  src: { mode: 'site', url: 'https://example.com', duration: 100 },
  seq: 1,
  by: 'host',
  ...overrides,
});

const plan = (
  localSample: PlaybackSample,
  remoteState: PlaybackState,
  options: { now?: number; receivedAt?: number; lastCorrectionAt?: number } = {},
) =>
  planCorrection({
    local: localSample,
    remote: remoteState,
    receivedAt: options.receivedAt ?? 1000,
    now: options.now ?? 3000,
    lastCorrectionAt: options.lastCorrectionAt ?? 0,
  });

describe('planCorrection', () => {
  it('выравнивает play/pause в первую очередь', () => {
    expect(plan(local({ playing: false }), remote())).toEqual({ kind: 'play' });
    expect(plan(local({ playing: true }), remote({ playing: false }))).toEqual({ kind: 'pause' });
  });

  it('точное совпадение не трогает', () => {
    // remote t=10 при now-receivedAt=2 c → 12; local = 12.
    expect(plan(local({ time: 12 }), remote())).toBeNull();
  });

  it('расхождение > 1.5 с — seek к спроецированному времени', () => {
    const action = plan(local({ time: 20 }), remote());
    expect(action).toEqual({ kind: 'seek', t: 12 });
  });

  it('расхождение 0.3–1.5 с — временная скорость', () => {
    const file = remote({ src: { mode: 'local', duration: 100 } });
    const ahead = plan(local({ time: 13 }), file);
    expect(ahead?.kind).toBe('rate');
    expect(ahead?.rate).toBeCloseTo(0.95, 5);
    expect(ahead?.holdMs).toBe(4000);

    const behind = plan(local({ time: 11 }), file);
    expect(behind?.kind).toBe('rate');
    expect(behind?.rate).toBeCloseTo(1.05, 5);
  });

  it('при просмотре сайта пропускает отклонения меньше секунды и сохраняет выбранную скорость', () => {
    expect(plan(local({ time: 11.2 }), remote())).toBeNull();
    expect(plan(local({ time: 12.8 }), remote())).toBeNull();
    expect(plan(local({ time: 11 }), remote())).toEqual({ kind: 'seek', t: 12 });
    expect(plan(local({ time: 13, rate: 1.5 }), remote({ rate: 1.5 }))).toBeNull();
    expect(plan(local({ time: 14, rate: 1.5 }), remote({ rate: 1.5 }))).toEqual({ kind: 'seek', t: 13 });
    expect(plan(local({ time: 11, rate: 0.95 }), remote())).toEqual({ kind: 'rate', rate: 1 });
    expect(plan(local({ time: 11, rate: 1.05 }), remote())).toEqual({ kind: 'rate', rate: 1 });
  });

  it('расхождение < 0.3 с игнорируется', () => {
    expect(plan(local({ time: 12.2 }), remote())).toBeNull();
  });

  it('не чаще одной коррекции в 2 секунды', () => {
    expect(plan(local({ time: 20 }), remote(), { lastCorrectionAt: 2000 })).toBeNull();
    expect(
      plan(local({ time: 20 }), remote(), { lastCorrectionAt: 1000, now: 3000 }),
    ).not.toBeNull();
  });

  it('догоняет перемотку даже при паузе на обоих устройствах', () => {
    const paused = remote({ playing: false, t: 42 });
    expect(plan(local({ time: 20 }), paused)).toEqual({ kind: 'pause' });
    expect(plan(local({ playing: false, time: 20 }), paused)).toEqual({ kind: 'seek', t: 42 });
    expect(plan(local({ playing: false, time: 42.1 }), paused)).toBeNull();
  });

  it('восстанавливает скорость ведущего, даже если позиции уже совпали', () => {
    expect(plan(local({ time: 13 }), remote({ rate: 1.5 }))).toEqual({ kind: 'rate', rate: 1.5 });
    expect(plan(local({ playing: false, time: 10 }), remote({ playing: false, rate: 2 })))
      .toEqual({ kind: 'rate', rate: 2 });
  });

  it('не ждёт cooldown перед первой коррекцией', () => {
    expect(plan(local({ time: 20 }), remote(), { now: 1000 })).toEqual({ kind: 'seek', t: 10 });
  });

  it('не запускает заново короткий локальный файл, если ведущий уже за его концом', () => {
    const ended = local({ time: 60, duration: 60, playing: false });
    expect(plan(ended, remote({ t: 75 }))).toBeNull();
  });
});

describe('CommandRateLimiter', () => {
  it('пропускает 5 команд за окно и сбрасывается', () => {
    const limiter = new CommandRateLimiter(5, 5000);
    for (let index = 0; index < 5; index += 1) {
      expect(limiter.allow(1000)).toBe(true);
    }
    expect(limiter.allow(1000)).toBe(false);
    expect(limiter.allow(6001)).toBe(true);
  });
});
