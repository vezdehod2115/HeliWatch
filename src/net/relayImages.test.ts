import { afterEach, describe, expect, it, vi } from 'vitest';
import { readRelayImage, RELAY_IMAGE_MAX_BYTES, RelayImageSender, type RelayImagePayload } from './relayImages';

const photo = { bytes: new Uint8Array(26 * 1024).fill(42), mime: 'image/jpeg', w: 640, h: 360 };
const id = 'fixture-img';

afterEach(() => vi.useRealTimers());

function transfer() {
  const sender = new RelayImageSender();
  let ready!: () => void;
  const queued = new Promise<void>((resolve) => { ready = resolve; });
  const enqueue = vi.fn((_peer: string, _payload: RelayImagePayload, _pending: () => boolean) => {
    ready();
    return true;
  });
  const progress = vi.fn();
  const done = sender.send({ id, photo, scope: 'chat', recipients: ['one', 'two'],
    isCurrent: () => true, send: enqueue, onProgress: progress });
  return { sender, enqueue, progress, queued, done };
}

describe('фото через реле: квитанции и повтор передачи', () => {
  it('повторяет занятую очередь через 250 мс, не пересылая фото принявшему его участнику', async () => {
    vi.useFakeTimers();
    const sender = new RelayImageSender();
    let ready!: () => void;
    const offered = new Promise<void>((resolve) => { ready = resolve; });
    const enqueue = vi.fn((peer: string) => {
      ready();
      return peer === 'one' || enqueue.mock.calls.length > 2;
    });
    const done = sender.send({ id, photo, scope: 'chat', recipients: ['one', 'two'],
      isCurrent: () => true, send: enqueue });
    await offered;
    expect(enqueue.mock.calls.map(([peer]) => peer)).toEqual(['one', 'two']);
    await vi.advanceTimersByTimeAsync(250);
    expect(enqueue.mock.calls.map(([peer]) => peer)).toEqual(['one', 'two', 'two']);
    sender.acknowledge(id, 'one');
    sender.acknowledge(id, 'two');
    expect(await done).toMatchObject({ ok: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ограничивает ожидание постоянно занятой очереди и очищает таймер', async () => {
    vi.useFakeTimers();
    const sender = new RelayImageSender();
    let ready!: () => void;
    const offered = new Promise<void>((resolve) => { ready = resolve; });
    const enqueue = vi.fn(() => { ready(); return false; });
    const done = sender.send({ id, photo, scope: 'chat', recipients: ['one'], isCurrent: () => true, send: enqueue });
    await offered;
    await vi.advanceTimersByTimeAsync(42_000);
    expect(await done).toMatchObject({ ok: false, error: 'Очередь отправки фото занята' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('повторяет передачу только для тех, кто ещё не подтвердил фото', async () => {
    vi.useFakeTimers();
    const { sender, enqueue, progress, queued, done } = transfer();
    await queued;
    expect(enqueue.mock.calls.map(([peer]) => peer)).toEqual(['one', 'two']);
    const [, payload, pendingOne] = enqueue.mock.calls[0]!;
    expect(await readRelayImage(payload)).toEqual(photo.bytes);
    expect(await readRelayImage({ ...payload, sha256: '0'.repeat(64) })).toBeNull();
    sender.acknowledge(id, 'stranger');
    expect(progress).not.toHaveBeenCalled();
    sender.acknowledge(id, 'one');
    expect(pendingOne()).toBe(false);
    expect(progress).toHaveBeenLastCalledWith(photo.bytes.length / 2, photo.bytes.length);
    await vi.advanceTimersToNextTimerAsync();
    expect(enqueue.mock.calls.map(([peer]) => peer)).toEqual(['one', 'two', 'two']);
    sender.acknowledge(id, 'two');
    expect((await done).ok).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('не считает записанное в сокет фото доставленным, если нет ответа', async () => {
    vi.useFakeTimers();
    const { enqueue, queued, done } = transfer();
    await queued;
    await vi.runAllTimersAsync();
    expect(enqueue).toHaveBeenCalledTimes(4);
    expect(await done).toMatchObject({ ok: false, cancelled: false, error: 'Фото не подтверждено получателем' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('прекращает передачу сразу при отмене и отклоняет фото сверх лимита', async () => {
    vi.useFakeTimers();
    const { sender, enqueue, queued, done } = transfer();
    await queued;
    sender.cancel(id);
    expect(await done).toMatchObject({ ok: false, cancelled: true });
    expect(enqueue.mock.calls.every(([, , pending]) => !pending())).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(await sender.send({ id, photo: { ...photo, bytes: new Uint8Array(RELAY_IMAGE_MAX_BYTES + 1) },
      scope: 'chat', recipients: ['one'], isCurrent: () => true, send: enqueue })).toMatchObject({ ok: false });
    expect(enqueue).toHaveBeenCalledTimes(2);
  });
});
