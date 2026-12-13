import { describe, expect, it, vi } from 'vitest';
import { createRoomEntry } from './roomEntry';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((fulfill, fail) => { resolve = fulfill; reject = fail; });
  return { promise, resolve, reject };
}

describe('room entry', () => {
  it('loads on demand, accepts the first tap and reuses the loaded component synchronously', async () => {
    const module = deferred<() => null>();
    const room = () => null;
    const load = vi.fn(() => module.promise);
    const entry = createRoomEntry(load);
    const enterFirst = vi.fn();
    const enterAgain = vi.fn();
    const onError = vi.fn();

    expect(load).not.toHaveBeenCalled();
    entry.enter(enterFirst, onError);
    entry.enter(enterAgain, onError);
    expect(load).toHaveBeenCalledTimes(1);
    expect(enterFirst).not.toHaveBeenCalled();

    module.resolve(room);
    await vi.waitFor(() => expect(enterFirst).toHaveBeenCalledExactlyOnceWith(room));
    expect(enterAgain).not.toHaveBeenCalled();
    entry.enter(enterAgain, onError);
    expect(enterAgain).toHaveBeenCalledExactlyOnceWith(room);
    expect(load).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports rejection without entering, then retries the import on the next tap', async () => {
    const room = () => null;
    const load = vi.fn<() => Promise<typeof room>>()
      .mockRejectedValueOnce(new Error('Could not load room'))
      .mockResolvedValueOnce(room);
    const entry = createRoomEntry(load);
    const commit = vi.fn();
    const onError = vi.fn();

    entry.enter(commit, onError);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(commit).not.toHaveBeenCalled();
    entry.enter(commit, onError);
    await vi.waitFor(() => expect(commit).toHaveBeenCalledExactlyOnceWith(room));
    expect(load).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('discards the cancelled transition and lets a new request use the in-flight import', async () => {
    const module = deferred<string>();
    const load = vi.fn(() => module.promise);
    const entry = createRoomEntry(load);
    const cancelled = vi.fn();
    const commit = vi.fn();
    const onError = vi.fn();

    entry.enter(cancelled, onError);
    entry.cancel();
    entry.enter(commit, onError);
    module.resolve('room');
    await vi.waitFor(() => expect(commit).toHaveBeenCalledExactlyOnceWith('room'));
    expect(cancelled).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(['resolve', 'reject'] as const)('ignores an import that settles after cancellation (%s)', async (settle) => {
    const module = deferred<string>();
    const entry = createRoomEntry(() => module.promise);
    const commit = vi.fn();
    const onError = vi.fn();
    entry.enter(commit, onError);
    entry.cancel();
    module[settle]('room');
    await module.promise.catch(() => undefined);
    await Promise.resolve();
    expect(commit).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });
});
