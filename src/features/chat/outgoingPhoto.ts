import { createUlid } from '../../net/protocol';
import { useChatStore } from '../../stores/chat';
import { prepareImage, validateImageFile, type PreparedImage } from './imagePrep';

/** Reserve the visible message before decoding, canvas work, or network I/O. */
export function startChatPhoto(options: {
  file: File;
  id?: string;
  author: { userId: string; name: string; color: string };
  maxBytes?: number;
  isCurrent: () => boolean;
  send: (prepared: PreparedImage, id: string) => void;
  notify: (message: string) => void;
  prepare?: typeof prepareImage;
  yieldToPaint?: () => Promise<void>;
}): { id: string; done: Promise<void>; cancel: () => void } {
  validateImageFile(options.file);
  const id = options.id ?? createUlid();
  let cancelled = false;
  const store = useChatStore.getState();
  store.clearImage(id);
  store.setImage(id, URL.createObjectURL(options.file));
  store.addMessage({ id, imageId: id, from: options.author.userId, name: options.author.name,
    color: options.author.color, ts: Date.now(), kind: 'image', self: true, pending: true });
  store.updateMessage(id, { pending: true, failed: false, text: undefined });
  store.setTransfer({ id, direction: 'out', progress: 0, total: options.file.size, phase: 'preparing' });
  const done = (async () => {
    // Give React a painted frame before asking WebView to decode a large photo.
    await (options.yieldToPaint?.() ?? new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    if (cancelled || !options.isCurrent()) return;
    const prepared = await (options.prepare ?? prepareImage)(options.file, options.maxBytes);
    if (cancelled || !options.isCurrent()) { URL.revokeObjectURL(prepared.previewUrl); return; }
    useChatStore.getState().clearImage(id);
    options.send(prepared, id);
  })().catch((error: unknown) => {
    if (cancelled || !options.isCurrent()) return;
    const state = useChatStore.getState();
    state.clearTransfer(id);
    state.updateMessage(id, { pending: false, failed: true });
    options.notify(error instanceof Error ? error.message : 'Не удалось подготовить фото');
  });
  return { id, done, cancel: () => {
    cancelled = true;
    if (!options.isCurrent()) return;
    const state = useChatStore.getState();
    state.clearTransfer(id);
    state.updateMessage(id, { pending: false, failed: true, text: 'Отменено' });
  } };
}
