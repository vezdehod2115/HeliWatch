import { useChatStore } from '../../stores/chat';

export const FULLSCREEN_CHAT_NOTICE_MS = 4500;
const PREVIEW_LENGTH = 80;

export interface FullscreenChatPreview {
  id: string;
  authorId: string;
  author: string;
  color: string;
  text: string;
}

function compactLine(text: string, maxLength: number): string {
  const chars = Array.from(text.replace(/\s+/g, ' ').trim());
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join('')}…` : chars.join('');
}

/** Подписка существует только в полноэкранном плеере; текущее сообщение не переигрываем. */
export function subscribeFullscreenChat(
  roomCode: string,
  selfUserId: string,
  onPreview: (preview: FullscreenChatPreview | null) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };

  const unsubscribe = useChatStore.subscribe((state, previous) => {
    const message = state.latestIncoming;
    if (state.roomCode !== roomCode || !message) {
      if (timer !== undefined) {
        clear();
        onPreview(null);
      }
      return;
    }
    if (message === previous.latestIncoming || message.from === selfUserId) return;
    const text = message.kind === 'image'
      ? 'Фото в чате'
      : compactLine(message.text ?? '', PREVIEW_LENGTH);
    if (!text) return;

    clear();
    timer = setTimeout(() => {
      timer = undefined;
      onPreview(null);
    }, FULLSCREEN_CHAT_NOTICE_MS);
    onPreview({
      id: message.id,
      authorId: message.from,
      author: compactLine(message.name, 40) || 'Друг',
      color: message.color,
      text,
    });
  });

  return () => {
    unsubscribe();
    clear();
  };
}
