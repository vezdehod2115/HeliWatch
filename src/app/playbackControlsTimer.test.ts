import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPlaybackControlsTimer } from './playbackControlsTimer';

afterEach(() => vi.useRealTimers());

describe('автоскрытие управления плеером', () => {
  it('скрывает панель после 4,2 секунды без действий', () => {
    vi.useFakeTimers();
    const hide = vi.fn();
    const timer = createPlaybackControlsTimer(hide);
    timer.restart();
    vi.advanceTimersByTime(4199);
    expect(hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(hide).toHaveBeenCalledOnce();
  });

  it('отсчитывает время заново после выбора скорости или другого действия', () => {
    vi.useFakeTimers();
    const hide = vi.fn();
    const timer = createPlaybackControlsTimer(hide);
    timer.restart();
    vi.advanceTimersByTime(3000);
    timer.restart();
    vi.advanceTimersByTime(4199);
    expect(hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(hide).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('сохраняет панель при удержании ползунка и снова скрывает после отпускания', () => {
    vi.useFakeTimers();
    const hide = vi.fn();
    const timer = createPlaybackControlsTimer(hide);
    timer.restart();
    vi.advanceTimersByTime(1000);
    timer.cancel();
    vi.advanceTimersByTime(10000);
    expect(hide).not.toHaveBeenCalled();
    timer.restart();
    vi.advanceTimersByTime(4200);
    expect(hide).toHaveBeenCalledOnce();
    timer.restart();
    timer.cancel();
    vi.advanceTimersByTime(4200);
    expect(hide).toHaveBeenCalledOnce();
  });
});
