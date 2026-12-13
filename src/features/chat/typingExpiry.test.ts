import { afterEach, describe, expect, it, vi } from 'vitest';
import { useChatStore } from '../../stores/chat';
import { startTypingExpiry } from './typingExpiry';

class Visibility extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible';

  setVisibility(visibilityState: DocumentVisibilityState) {
    this.visibilityState = visibilityState;
    this.dispatchEvent(new Event('visibilitychange'));
  }
}

describe('room typing expiry', () => {
  afterEach(() => {
    useChatStore.getState().reset();
    vi.useRealTimers();
  });

  it('sleeps when empty and schedules only the next expiry, including refreshes', () => {
    vi.useFakeTimers({ now: 0 });
    const stop = startTypingExpiry(useChatStore, new Visibility());
    const typing = useChatStore.getState();
    expect(vi.getTimerCount()).toBe(0);
    typing.setTyping('a', 'A', true);
    vi.advanceTimersByTime(1000);
    typing.setTyping('b', 'B', true);
    typing.setTyping('a', 'A', true);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(3000);
    expect(Object.keys(useChatStore.getState().typing)).toEqual(['a', 'b']);
    vi.advanceTimersByTime(1000);
    expect(useChatStore.getState().typing).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
    stop();
  });

  it('cancels work in the background and prunes expired peers on resume', () => {
    vi.useFakeTimers({ now: 0 });
    const visibility = new Visibility();
    const stop = startTypingExpiry(useChatStore, visibility);
    useChatStore.getState().setTyping('a', 'A', true);
    visibility.setVisibility('hidden');
    vi.advanceTimersByTime(5000);
    expect(vi.getTimerCount()).toBe(0);
    expect(useChatStore.getState().typing.a).toBeDefined();
    visibility.setVisibility('visible');
    expect(useChatStore.getState().typing).toEqual({});
    useChatStore.getState().setTyping('b', 'B', true);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    visibility.setVisibility('hidden');
    visibility.setVisibility('visible');
    expect(vi.getTimerCount()).toBe(0);
  });
});
