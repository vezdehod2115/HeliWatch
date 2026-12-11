import { afterEach, expect, it, vi } from 'vitest';
import { startChatPhoto } from './outgoingPhoto';
import { useChatStore } from '../../stores/chat';
import type { PreparedImage } from './imagePrep';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function setup() {
  useChatStore.getState().init('test');
  const preparation = deferred<PreparedImage>();
  const prepare = vi.fn(() => preparation.promise);
  const send = vi.fn((photo: PreparedImage, id: string) => useChatStore.getState().setImage(id, photo.previewUrl));
  const notify = vi.fn();
  const options = { file: new File(['original'], 'photo.jpg', { type: 'image/jpeg' }),
    author: { userId: 'self', name: 'Аня', color: '#6ff0c4' },
    isCurrent: () => true, prepare, send, notify, yieldToPaint: async () => {} };
  const photo: PreparedImage = { bytes: Uint8Array.of(1), mime: 'image/jpeg', w: 1, h: 1,
    previewUrl: URL.createObjectURL(new Blob(['prepared'])) };
  return { preparation, options, photo };
}
afterEach(() => useChatStore.getState().reset());

it('показывает исходное фото синхронно до декодирования и отправляет с тем же ID', async () => {
  const { preparation, options, photo } = setup();
  const task = startChatPhoto(options);
  const state = useChatStore.getState();
  expect(state.messages).toMatchObject([{ id: task.id, imageId: task.id, pending: true }]);
  expect(state.transfers[task.id]?.phase).toBe('preparing');
  expect(options.prepare).not.toHaveBeenCalled();
  const originalUrl = state.images[task.id]!;
  expect(await (await fetch(originalUrl)).text()).toBe('original');
  preparation.resolve(photo);
  await task.done;
  expect(options.send).toHaveBeenCalledExactlyOnceWith(photo, task.id);
  expect(useChatStore.getState().messages).toHaveLength(1);
  await expect(fetch(originalUrl)).rejects.toThrow();
});

it.each(['cancel', 'leave'] as const)('не отправляет результат после %s во время подготовки', async (action) => {
  const { preparation, options, photo } = setup();
  let current = true;
  const task = startChatPhoto({ ...options, isCurrent: () => current });
  await Promise.resolve();
  if (action === 'cancel') task.cancel();
  else { current = false; useChatStore.getState().reset(); }
  preparation.resolve(photo);
  await task.done;
  expect(options.send).not.toHaveBeenCalled();
  expect(options.notify).not.toHaveBeenCalled();
  await expect(fetch(photo.previewUrl)).rejects.toThrow();
  if (action === 'cancel') expect(useChatStore.getState().messages[0]).toMatchObject({ failed: true, text: 'Отменено' });
  else expect(useChatStore.getState().messages).toEqual([]);
});

it('сохраняет превью ошибки и повторяет подготовку в том же сообщении', async () => {
  const { options, photo } = setup();
  const failure = startChatPhoto({ ...options, prepare: async () => { throw new Error('decode failed'); } });
  await failure.done;
  expect(useChatStore.getState().messages[0]?.failed).toBe(true);
  expect(options.notify).toHaveBeenCalledWith('decode failed');
  const retry = startChatPhoto({ ...options, id: failure.id, prepare: async () => photo });
  await retry.done;
  expect(useChatStore.getState().messages).toMatchObject([{ id: failure.id, pending: true, failed: false }]);
  expect(options.send).toHaveBeenCalledExactlyOnceWith(photo, failure.id);
});
