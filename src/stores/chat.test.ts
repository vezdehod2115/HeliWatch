import { afterEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../net/protocol';
import { useChatStore } from './chat';

function text(id: string, content = id): ChatMessage {
  return { id, from: 'guest', name: 'Гость', color: '#6ff0c4', ts: 1, kind: 'text', text: content };
}

afterEach(() => useChatStore.getState().reset());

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
    expect(state.unread).toBe(1);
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
    expect(state.unread).toBe(0);
  });
});
