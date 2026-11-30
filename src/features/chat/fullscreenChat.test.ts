import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../net/protocol';
import { useChatStore } from '../../stores/chat';
import { FULLSCREEN_CHAT_NOTICE_MS, subscribeFullscreenChat } from './fullscreenChat';

function message(id: string, patch: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    from: 'guest',
    name: 'Лера',
    color: '#6ff0c4',
    ts: 1,
    kind: 'text',
    text: 'Привет',
    ...patch,
  };
}

const chat = useChatStore.getState();
const disposers: Array<() => void> = [];

function listen(room = 'ROOM') {
  const show = vi.fn();
  const dispose = subscribeFullscreenChat(room, 'self', show);
  disposers.push(dispose);
  return { show, dispose };
}

beforeEach(() => {
  vi.useFakeTimers();
  chat.init('ROOM');
});

afterEach(() => {
  disposers.splice(0).forEach((dispose) => dispose());
  chat.reset();
  vi.useRealTimers();
});

describe('уведомления чата в комнатном fullscreen', () => {
  it('показывает только новые входящие: без своего текста, истории и дублей', () => {
    const before = message('before');
    chat.addMessage(before);
    const { show } = listen();
    chat.loadMessages([message('history'), before]);
    chat.addMessage(message('mine', { self: true }));
    chat.addMessage(message('my-id', { from: 'self' }));
    expect(show).not.toHaveBeenCalled();

    const next = message('next', { text: '  одно\n  два\tтри ' });
    chat.addMessage(next);
    chat.addMessage({ ...next });
    chat.updateMessage(next.id, { name: 'Оля' });
    expect(show.mock.calls).toEqual([[{
      id: 'next', authorId: 'guest', author: 'Лера', color: '#6ff0c4', text: 'одно два три',
    }]]);
  });

  it('показывает автора доставленного фото один раз, без прогресса и локального фото', () => {
    const { show } = listen();
    const pending = message('photo', { kind: 'image', imageId: 'photo', pending: true, from: '', name: 'Друг', text: undefined });
    chat.addMessage(pending);
    chat.addMessage({ ...pending, id: 'failed' });
    chat.updateMessage('failed', { failed: true, pending: false });
    chat.addMessage({ ...pending, id: 'local', self: true });
    chat.updateMessage('local', { pending: false });
    expect(show).not.toHaveBeenCalled();

    const delivered = { ...pending, pending: false, from: 'guest', name: 'Саша' };
    chat.updateMessage('photo', delivered);
    chat.addMessage(delivered);
    expect(show.mock.calls).toEqual([[{
      id: 'photo', authorId: 'guest', author: 'Саша', color: '#6ff0c4', text: 'Фото в чате',
    }]]);
  });

  it('сокращает превью без повреждения Unicode и обновляет таймер при новом сообщении', () => {
    const { show } = listen();
    chat.addMessage(message('first', { text: '😀'.repeat(100) }));
    expect(show).toHaveBeenLastCalledWith({
      id: 'first', authorId: 'guest', author: 'Лера', color: '#6ff0c4', text: `${'😀'.repeat(79)}…`,
    });
    vi.advanceTimersByTime(FULLSCREEN_CHAT_NOTICE_MS - 1);
    chat.addMessage(message('second'));
    vi.advanceTimersByTime(FULLSCREEN_CHAT_NOTICE_MS - 1);
    expect(show).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1);
    expect(show).toHaveBeenLastCalledWith(null);
  });

  it('на выходе отключает таймер и не повторяет сообщения при входе, в новой комнате сбрасывается', () => {
    const first = listen();
    chat.addMessage(message('first'));
    first.dispose();
    chat.addMessage(message('while-hidden'));
    const reentered = listen();
    vi.advanceTimersByTime(FULLSCREEN_CHAT_NOTICE_MS);
    expect(first.show).toHaveBeenCalledTimes(1);
    expect(reentered.show).not.toHaveBeenCalled();

    chat.addMessage(message('fresh'));
    chat.init('NEXT');
    expect(reentered.show).toHaveBeenLastCalledWith(null);
    const nextRoom = listen('NEXT');
    chat.addMessage(message('next-room'));
    expect(reentered.show).toHaveBeenCalledTimes(2);
    expect(nextRoom.show).toHaveBeenCalledOnce();
  });
});
