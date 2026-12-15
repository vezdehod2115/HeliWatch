import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../net/protocol';
import { retainChatImage, useChatStore } from './chat';

function text(id: string, content = id): ChatMessage {
  return { id, from: 'guest', name: 'Гость', color: '#6ff0c4', ts: 1, kind: 'text', text: content };
}

function photo(id: string, imageId = id): ChatMessage {
  return { ...text(id), kind: 'image', imageId };
}

function addTextMessages(count: number, prefix = 'text') {
  const chat = useChatStore.getState();
  for (let index = 0; index < count; index += 1) chat.addMessage(text(`${prefix}-${index}`));
}

afterEach(() => {
  useChatStore.getState().reset();
  vi.restoreAllMocks();
});

describe('история чата комнаты', () => {
  it('не стирает и не дублирует live-сообщение при позднем чтении SQLite', () => {
    const chat = useChatStore.getState();
    chat.init('ROOM');
    const live = text('live', 'новое');
    chat.addMessage(live);
    chat.loadMessages([text('older'), text('older'), text(live.id, 'из базы')]);
    const state = useChatStore.getState();
    expect(state.messages).toEqual([text('older'), live]);
    expect(state.latestIncoming).toBe(live);
  });

  it('не сигнализирует о новой доставке при загрузке истории и сохраняет лимит', () => {
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.addMessage({ ...text('own'), self: true });
    chat.loadMessages(Array.from({ length: 300 }, (_, index) => text(`history-${index}`)));
    const state = useChatStore.getState();
    expect(state.messages).toHaveLength(300);
    expect(state.messages[0]?.id).toBe('history-1');
    expect(state.messages.at(-1)?.id).toBe('own');
    expect(state.latestIncoming).toBeNull();
  });
});

describe('URL фото комнаты', () => {
  it('на 1000 фото держит до 300 сообщений плюс открытое фото до закрытия последнего просмотра', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.setImage('0', 'blob:0');
    chat.addMessage(photo('0'));
    const closeFirst = retainChatImage('blob:0')!;
    const closeSecond = retainChatImage('blob:0')!;

    for (let index = 1; index < 1000; index += 1) {
      chat.setImage(`${index}`, `blob:${index}`);
      chat.addMessage(photo(`${index}`));
    }

    const current = useChatStore.getState();
    expect(current.messages).toHaveLength(300);
    expect(current.messages[0]?.id).toBe('700');
    expect(current.latestIncoming?.id).toBe('999');
    expect(Object.keys(current.images)).toHaveLength(301);
    expect(current.images['0']).toBe('blob:0');
    expect(revoke).toHaveBeenCalledTimes(699);
    expect(revoke).not.toHaveBeenCalledWith('blob:0');

    closeFirst();
    closeFirst();
    expect(useChatStore.getState().images['0']).toBe('blob:0');
    closeSecond();
    expect(useChatStore.getState().images['0']).toBeUndefined();
    expect(Object.keys(useChatStore.getState().images)).toHaveLength(300);
    expect(revoke).toHaveBeenLastCalledWith('blob:0');
  });

  it('учитывает общий imageId и несколько ключей одного URL', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.setImage('shared', 'blob:shared');
    chat.setImage('alias', 'blob:shared');
    chat.addMessage(photo('first', 'shared'));
    chat.addMessage(photo('second', 'shared'));
    chat.addMessage(photo('third', 'alias'));
    addTextMessages(298);
    expect(useChatStore.getState().images.shared).toBe('blob:shared');
    chat.addMessage(text('evict-second'));
    expect(useChatStore.getState().images.shared).toBeUndefined();
    expect(revoke).not.toHaveBeenCalled();
    chat.addMessage(text('evict-third'));
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:shared');
  });

  it('сохраняет предзагрузку, освобождает отсечённую историю и не уведомляет о ней', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM', { saveHistory: true });
    chat.setImage('preloaded', 'blob:preloaded');
    chat.setImage('old-history', 'blob:old');
    chat.setImage('other-preload', 'blob:other');
    addTextMessages(299);
    const latestIncoming = useChatStore.getState().latestIncoming;
    expect(revoke).not.toHaveBeenCalled();

    chat.loadMessages([photo('old-history'), photo('preloaded')]);

    const state = useChatStore.getState();
    expect(state.messages[0]?.id).toBe('preloaded');
    expect(state.images).toEqual({ preloaded: 'blob:preloaded', 'other-preload': 'blob:other' });
    expect(state.latestIncoming).toBe(latestIncoming);
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:old');
  });

  it.each([true, false])('при вытеснении не прерывает отправку или повтор (успех: %s)', (ok) => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.setImage('out', 'blob:out');
    chat.addMessage({ ...photo('out'), self: true, pending: true });
    const transfer = { id: 'out', direction: 'out', progress: 0, total: 10 } as const;
    chat.setTransfer(transfer);
    addTextMessages(300);
    chat.clearTransfer('out');
    expect(useChatStore.getState().images.out).toBe('blob:out');
    expect(revoke).not.toHaveBeenCalled();

    chat.updateMessage('out', { pending: false, failed: !ok });
    if (ok) {
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:out');
      expect(useChatStore.getState().images.out).toBeUndefined();
      return;
    }

    chat.setImage('out', 'blob:out');
    chat.addMessage({ ...photo('out'), self: true, pending: true });
    chat.setTransfer(transfer);
    chat.clearTransfer('out');
    chat.updateMessage('out', { pending: false });
    expect(useChatStore.getState().images.out).toBe('blob:out');
    expect(revoke).not.toHaveBeenCalled();
    addTextMessages(300, 'after-retry');
    expect(useChatStore.getState().images.out).toBeUndefined();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:out');
  });

  it('принимает завершённое входящее фото, чей черновик вытеснен', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.setTransfer({ id: 'incoming', direction: 'in', progress: 0, total: 10 });
    chat.addMessage({ ...photo('incoming'), pending: true });
    addTextMessages(300);
    chat.setImage('incoming', 'blob:incoming');
    chat.clearTransfer('incoming');
    chat.updateMessage('incoming', { pending: false });
    const delivered = photo('incoming');
    chat.addMessage(delivered);

    const state = useChatStore.getState();
    expect(state.images.incoming).toBe('blob:incoming');
    expect(state.latestIncoming).toBe(delivered);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('освобождает вытесненное готовое фото после завершения активной передачи', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.setImage('active', 'blob:active');
    chat.addMessage(photo('active'));
    chat.setTransfer({ id: 'active', direction: 'out', progress: 0, total: 10 });
    addTextMessages(300);
    expect(useChatStore.getState().images.active).toBe('blob:active');
    expect(revoke).not.toHaveBeenCalled();

    chat.clearTransfer('active');
    expect(useChatStore.getState().images.active).toBeUndefined();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:active');
  });

  it('при замене URL освобождает предыдущий после закрытия его просмотра', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.setImage('retry', 'blob:before-retry');
    chat.addMessage(photo('retry'));
    const close = retainChatImage('blob:before-retry')!;

    chat.setImage('retry', 'blob:after-retry');
    expect(revoke).not.toHaveBeenCalled();
    close();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:before-retry');
    expect(useChatStore.getState().images.retry).toBe('blob:after-retry');
  });

  it('при reset отзывает удерживаемые URL, а освобождение старого просмотра безопасно', () => {
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const chat = useChatStore.getState();
    chat.init('ROOM');
    chat.setImage('open', 'blob:open');
    const close = retainChatImage('blob:open')!;
    expect(retainChatImage('blob:dm')).toBeUndefined();
    chat.clearImage('open');
    expect(revoke).not.toHaveBeenCalled();
    chat.reset();
    close();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:open');
  });
});

it('не заменяет уведомление о сообщении событием входа или его копией из истории', () => {
  const chat = useChatStore.getState();
  chat.init('room');
  const incoming = text('incoming');
  const join = { ...text('room-join:room:guest:1'), system: true };
  chat.addMessage(incoming);
  chat.addMessage(join);
  chat.loadMessages([join]);
  const state = useChatStore.getState();
  expect(state.latestIncoming).toBe(incoming);
  expect(state.messages).toEqual([incoming, join]);
});
