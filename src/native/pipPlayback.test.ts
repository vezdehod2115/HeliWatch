import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import source from './inject/pip-playback.js?raw';
import type { PipPlaybackGuard } from './pipPlayback';

function installGuard(): PipPlaybackGuard {
  const page = { setTimeout, clearTimeout, __heliwatchPipPlayback: undefined as PipPlaybackGuard | undefined };
  new Function('window', source)(page);
  return page.__heliwatchPipPlayback!;
}

function media(paused = false) {
  const video = {
    isConnected: true,
    ended: false,
    paused,
    readyState: 4,
    currentSrc: 'video.mp4',
    play: vi.fn(async () => { video.paused = false; }),
  };
  return video;
}

describe('playback across the Android PiP transition', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('resumes when Android confirms PiP and does not publish the lifecycle pause', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepare(video);
    el.paused = true;
    expect(guard.onPause(video, report)).toBe(true);
    expect(el.play).not.toHaveBeenCalled();
    // Android may call prepare both from the entry point and the mode callback.
    guard.prepare(video);
    guard.enter();
    expect(guard.holdsPause(video)).toBe(true);
    await vi.runAllTimersAsync();
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(guard.isRecovering(video)).toBe(false);
    expect(report).not.toHaveBeenCalled();
  });

  it('can recover a pause delivered just after the PiP mode callback', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    guard.prepare(video);
    guard.enter();
    expect(el.play).not.toHaveBeenCalled();
    el.paused = true;
    const report = vi.fn();
    expect(guard.onPause(video, report)).toBe(true);
    await vi.runAllTimersAsync();
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
    expect(guard.onPause(video, report)).toBe(false);
  });

  it('recovers more than one lifecycle pause without sending play/pause echoes', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepare(video);
    guard.enter();
    el.paused = true;
    expect(guard.onPause(video, report)).toBe(true);
    await vi.advanceTimersByTimeAsync(600);
    expect(el.play).toHaveBeenCalledOnce();
    expect(el.paused).toBe(false);

    // A later visibility or resize callback interrupts the first recovery.
    el.paused = true;
    expect(guard.holdsPause(video)).toBe(true);
    expect(guard.onPause(video, report)).toBe(true);
    await vi.runAllTimersAsync();
    expect(el.play).toHaveBeenCalledTimes(2);
    expect(el.paused).toBe(false);
    expect(report).not.toHaveBeenCalled();
    expect(guard.onPause(video, report)).toBe(false);
  });

  it('does not retry a play after the room closes', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepare(video);
    guard.enter();
    el.paused = true;
    guard.onPause(video, report);
    guard.reset(false);
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('leaves a paused video paused and ignores a pause command during the transition', async () => {
    const guard = installGuard();
    const el = media(true);
    const video = el as unknown as HTMLVideoElement;
    guard.prepare(video);
    guard.enter();
    expect(el.play).not.toHaveBeenCalled();

    el.paused = false;
    guard.prepare(video);
    el.paused = true;
    const deferred = vi.fn();
    expect(guard.onPause(video, deferred)).toBe(true);
    guard.cancel(video); // UI or sync pause takes precedence over the pending recovery.
    expect(guard.onPause(video, deferred)).toBe(false);
    guard.enter();
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(deferred).not.toHaveBeenCalled();
  });

  it('does not resume a new source or an ended video', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    guard.prepare(video);
    el.paused = true;
    el.currentSrc = 'next.mp4';
    guard.enter();
    expect(el.play).not.toHaveBeenCalled();

    el.paused = false;
    guard.prepare(video);
    el.paused = true;
    el.ended = true;
    guard.enter();
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
  });

  it('resumes a background-only transition without waiting for a PiP callback', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    el.paused = true;
    expect(guard.onPause(video, report)).toBe(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(el.play).toHaveBeenCalledOnce();
    expect(el.paused).toBe(false);
    guard.endBackground();
    await vi.runAllTimersAsync();
    expect(report).not.toHaveBeenCalled();
  });

  it('activates an already prepared PiP transition when only background entry arrives', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepare(video);
    el.paused = true;
    guard.onPause(video, report);
    guard.prepareBackground(video);
    await vi.advanceTimersByTimeAsync(100);
    expect(el.play).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it('bounds background retries and does not prolong suppression on duplicate lifecycle callbacks', async () => {
    const guard = installGuard();
    const el = media();
    el.play.mockRejectedValue(new Error('focus unavailable'));
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    el.paused = true;
    guard.onPause(video, report);
    await vi.advanceTimersByTimeAsync(2000);
    expect(el.play).toHaveBeenCalledTimes(4);
    expect(report).not.toHaveBeenCalled();
    guard.prepareBackground(video);
    guard.enter(); // A late PiP confirmation must not prolong the background attempt either.
    await vi.advanceTimersByTimeAsync(600);
    expect(report).toHaveBeenCalledOnce();
    expect(guard.holdsPause(video)).toBe(false);
    expect(guard.onPause(video, report)).toBe(false);
    guard.endBackground();
    await vi.runAllTimersAsync();
    expect(el.play).toHaveBeenCalledTimes(4);
    expect(report).toHaveBeenCalledOnce();
  });

  it('reports the remaining background pause once and cancels a queued retry on foreground return', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    el.paused = true;
    guard.onPause(video, report);
    guard.endBackground();
    guard.endBackground();
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledOnce();
    expect(guard.holdsPause(video)).toBe(false);
  });

  it('does not arm background recovery for an intentionally paused player', async () => {
    const guard = installGuard();
    const el = media(true);
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    expect(guard.onPause(video, report)).toBe(false);
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
  });

  it('lets an explicit focus or user pause cancel background recovery', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    el.paused = true;
    guard.onPause(video, report);
    guard.cancel(video);
    guard.endBackground();
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
    expect(guard.onPause(video, report)).toBe(false);
  });

  it('does not resume a replaced MediaStream or another video during background entry', async () => {
    const guard = installGuard();
    const el = { ...media(), srcObject: {} };
    const video = el as unknown as HTMLVideoElement;
    const other = media() as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    expect(guard.onPause(other, report)).toBe(false);
    el.paused = true;
    guard.onPause(video, report);
    el.srcObject = {};
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('keeps an independent PiP entry armed when foreground return ends only background entry', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepare(video);
    guard.endBackground();
    el.paused = true;
    expect(guard.onPause(video, report)).toBe(true);
    guard.enter();
    await vi.runAllTimersAsync();
    expect(el.play).toHaveBeenCalledOnce();
    expect(report).not.toHaveBeenCalled();
  });

  it('does not replay an overdue background retry when WebView timers resume', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    el.paused = true;
    guard.onPause(video, report);
    // Advance wall time without delivering timers, as a suspended WebView does.
    vi.setSystemTime(Date.now() + 5000);
    expect(guard.holdsPause(video)).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(el.play).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(report).toHaveBeenCalledOnce();
  });

  it('does not revive an expired PiP attempt when confirmation arrives before its overdue timer', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepare(video);
    el.paused = true;
    guard.onPause(video, report);
    vi.setSystemTime(Date.now() + 5000);
    guard.enter();
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledOnce();
  });

  it('does not swallow a fresh pause before an expired background timer is delivered', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepareBackground(video);
    vi.setSystemTime(Date.now() + 5000);
    el.paused = true;
    expect(guard.onPause(video, report)).toBe(false);
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it('reports an actual pause if PiP is denied or WebView cannot resume', async () => {
    const guard = installGuard();
    const el = media();
    const video = el as unknown as HTMLVideoElement;
    const report = vi.fn();
    guard.prepare(video);
    el.paused = true;
    expect(guard.onPause(video, report)).toBe(true);
    await vi.runAllTimersAsync();
    expect(el.play).not.toHaveBeenCalled();
    expect(report).toHaveBeenCalledTimes(1);

    el.paused = false;
    el.play.mockRejectedValue(new Error('focus lost'));
    guard.prepare(video);
    guard.enter();
    el.paused = true;
    expect(guard.onPause(video, report)).toBe(true);
    await vi.runAllTimersAsync();
    expect(el.play).toHaveBeenCalledTimes(4);
    expect(report).toHaveBeenCalledTimes(2);
    expect(guard.holdsPause(video)).toBe(false);
  });
});
