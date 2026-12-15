import { memo, useEffect, useRef, type ChangeEvent, type ComponentProps, type KeyboardEvent } from 'react';
import { Icon } from '../../app/icons';
import type { ChatMessage } from '../../net/protocol';
import { useChatStore, type ChatTransfer } from '../../stores/chat';
import { Avatar } from '../profile/Avatar';
import { EmojiPanel } from './EmojiPanel';
import { QUICK_REACTIONS, REACTION_LABELS } from './emoji';
import { useRoomChatAvatarResolver } from './roomChatAvatars';

interface ChatPanelProps {
  messages: ChatMessage[];
  images: Record<string, string>;
  typingNames: string[];
  draft: string;
  emojiOpen: boolean;
  recents: string[];
  saveHistory: boolean;
  notice: string | null;
  canSend: boolean;
  onDraft: (text: string) => void;
  onSend: () => void;
  onPhoto?: (file: File) => void;
  onRetry: (messageId: string) => void;
  onCancelTransfer: (id: string) => void;
  onOpenImage: (imageId: string) => void;
  onEmoji: (emoji: string) => void;
  onReact: (emoji: string) => void;
  onToggleEmoji: () => void;
  onToggleSaveHistory: () => void;
}

function timeLabel(ts: number): string {
  const date = new Date(ts);
  const hours = date.getHours().toString().padStart(2, '0');
  const minutes = date.getMinutes().toString().padStart(2, '0');
  return `${hours}:${minutes}`;
}

function progressPercent(transfer: ChatTransfer | undefined): number {
  if (!transfer || transfer.total <= 0) {
    return 0;
  }
  return Math.min(100, Math.round((transfer.progress / transfer.total) * 100));
}

const MessageBubble = memo(function MessageBubble({
  message,
  hash,
  name,
  color,
  imageUrl,
  transfer,
  onOpenImage,
  onRetry,
  onCancelTransfer,
}: {
  message: ChatMessage;
  imageUrl?: string;
  transfer?: ChatTransfer;
  onOpenImage: (imageId: string) => void;
  onRetry: (messageId: string) => void;
  onCancelTransfer: (id: string) => void;
} & Pick<ComponentProps<typeof Avatar>, 'hash' | 'name' | 'color'>) {
  if (message.system) return (
    <div className="hw-chat-event">
      <span dir="auto">{message.text}</span>
      <time dateTime={new Date(message.ts).toISOString()}>{timeLabel(message.ts)}</time>
    </div>
  );
  const mine = message.self === true;
  return (
    <div className={`hw-msg${mine ? ' is-self' : ''}`}>
      <Avatar hash={hash} name={name} color={color} size={28} />
      <div className="hw-msg-main">
        {!mine && (
          <span className="hw-msg-author" style={{ color: message.color }} dir="auto">
            {message.name}
          </span>
        )}
        <div className={`hw-bubble${message.kind === 'image' && imageUrl ? ' hw-bubble--photo' : ''}${message.failed ? ' is-failed' : ''}`}>
          {message.kind === 'image' ? (
            imageUrl ? (
              <button
                type="button"
                className="hw-msgimage"
                onClick={() => message.imageId && onOpenImage(message.imageId)}
                aria-label="Открыть фото"
              >
                <img src={imageUrl} alt="Фото из чата" />
              </button>
            ) : message.historyPhoto ? (
              <span className="hw-msgimage-pending">
                {message.historyPhoto === 'missing' ? 'Фото больше нет в кэше' : 'Загрузка фото…'}
              </span>
            ) : (
              <div className="hw-msgimage-pending">
                <Icon name="photo" size={18} />
                <span>
                  {message.failed
                    ? 'Фото не доставлено'
                    : `Передача фото${transfer ? ` · ${progressPercent(transfer)}%` : '…'}`}
                </span>
                {!message.failed && message.imageId && (
                  <button
                    type="button"
                    className="hw-linkbtn"
                    onClick={() => onCancelTransfer(message.imageId ?? '')}
                  >
                    Отмена
                  </button>
                )}
                {message.failed && (
                  <button
                    type="button"
                    className="hw-linkbtn"
                    onClick={() => onRetry(message.id)}
                  >
                    Повторить
                  </button>
                )}
              </div>
            )
          ) : (
            <span className="hw-msgtext">{message.text}</span>
          )}
          <span className="hw-msg-time">{timeLabel(message.ts)}</span>
        </div>
        {transfer && message.kind === 'image' && (
          <span className="hw-msg-progress" aria-hidden="true">
            <span style={{ width: `${progressPercent(transfer)}%` }} />
          </span>
        )}
        {mine && message.kind === 'image' && imageUrl && (transfer || message.failed) && (
          <span className="hw-msgphoto-status" role="status">
            <span>{message.failed ? (message.text === 'Отменено' ? 'Отменено' : 'Фото не отправлено')
              : transfer?.phase === 'preparing' ? 'Подготовка фото…' : 'Отправка…'}</span>
            <button type="button" className="hw-linkbtn" onClick={() => message.failed ? onRetry(message.id) : onCancelTransfer(message.id)}>
              {message.failed ? 'Повторить' : 'Отмена'}
            </button>
          </span>
        )}
      </div>
    </div>
  );
});

function ImageMessageBubble(props: ComponentProps<typeof MessageBubble>) {
  const id = props.message.imageId;
  const transfer = useChatStore((state) => id ? state.transfers[id] : undefined);
  return <MessageBubble {...props} transfer={transfer} />;
}

const ChatHistory = memo(function ChatHistory({ messages, images, onOpenImage, onRetry, onCancelTransfer }: Pick<
  ChatPanelProps, 'messages' | 'images' | 'onOpenImage' | 'onRetry' | 'onCancelTransfer'
>) {
  const avatarFor = useRoomChatAvatarResolver();
  if (messages.length === 0) {
    return (
      <div className="hw-chatempty">
        <span className="hw-chatempty-icon"><Icon name="chat" size={24} /></span>
        <strong>Обсуждайте вместе</strong>
        <p>Напишите первое сообщение или отправьте реакцию на видео.</p>
      </div>
    );
  }
  return messages.map((message) => {
    const Bubble = message.imageId ? ImageMessageBubble : MessageBubble;
    return <Bubble
      key={message.id}
      message={message}
      {...avatarFor(message)}
      imageUrl={message.imageId ? images[message.imageId] : undefined}
      onOpenImage={onOpenImage}
      onRetry={onRetry}
      onCancelTransfer={onCancelTransfer}
    />;
  });
});

/**
 * Панель чата комнаты: сообщения, фото с прогрессом, эмодзи-панель,
 * быстрые реакции и переключатель истории.
 *
 * Тап-роутинг: панель — один регион `chat`, эмодзи-панель — вложенный `emojipanel`.
 */
export function ChatPanel({
  messages,
  images,
  typingNames,
  draft,
  emojiOpen,
  recents,
  saveHistory,
  notice,
  canSend,
  onDraft,
  onSend,
  onPhoto,
  onRetry,
  onCancelTransfer,
  onOpenImage,
  onEmoji,
  onReact,
  onToggleEmoji,
  onToggleSaveHistory,
}: ChatPanelProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const lastMessage = useRef<string | undefined>(undefined);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const list = listRef.current;
    if (list) {
      const last = messages.at(-1);
      if (followBottom.current || (!last?.system && last?.self && last.id !== lastMessage.current)) {
        followBottom.current = true;
        list.scrollTop = list.scrollHeight;
      }
      lastMessage.current = last?.id;
    }
  }, [messages, typingNames.length, emojiOpen]);

  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (followBottom.current) list.scrollTop = list.scrollHeight;
    });
    observer.observe(list);
    return () => observer.disconnect();
  }, []);

  const onFile = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) {
      onPhoto?.(file);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (canSend) onSend();
    }
  };

  return (
    <section className="hw-chatpanel" data-hw-region="chat" aria-label="Чат комнаты">
      <header className="hw-chathead">
        <strong>Чат комнаты</strong>
        <button
          type="button"
          className={`hw-iconbtn hw-iconbtn--small${saveHistory ? ' is-active' : ''}`}
          onClick={onToggleSaveHistory}
          aria-pressed={saveHistory}
          title={
            saveHistory
              ? 'История чата сохраняется на этом телефоне'
              : 'Сохранять историю чата на этом телефоне'
          }
          aria-label="Сохранять историю чата"
        >
          <Icon name="history" size={18} />
        </button>
      </header>

      <div className="hw-chatmessages" ref={listRef} onScroll={(event) => {
        const list = event.currentTarget;
        followBottom.current = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
      }}>
        <ChatHistory messages={messages} images={images} onOpenImage={onOpenImage}
          onRetry={onRetry} onCancelTransfer={onCancelTransfer} />
        {typingNames.length > 0 && (
          <p className="hw-typing" role="status">
            {typingNames.length === 1
              ? `${typingNames[0]} печатает…`
              : `Печатают: ${typingNames.join(', ')}`}
          </p>
        )}
      </div>

      {notice ? (
        <p className="hw-chatnotice" role="status">
          {notice}
        </p>
      ) : null}

      {emojiOpen && <EmojiPanel recents={recents} onPick={onEmoji} />}

      <div className="hw-reactionsrow" role="group" aria-label="Реакции на видео">
        {QUICK_REACTIONS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className="hw-reactionbtn"
            onClick={() => onReact(emoji)}
            disabled={!canSend}
            title={REACTION_LABELS[emoji] ?? emoji}
            aria-label={REACTION_LABELS[emoji] ?? emoji}
          >
            {emoji}
          </button>
        ))}
      </div>

      <div className="hw-composer">
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          className="hw-fileinput"
          onChange={onFile}
          aria-hidden="true"
          tabIndex={-1}
        />
        <button
          type="button"
          className="hw-iconbtn hw-iconbtn--small"
          onClick={() => fileRef.current?.click()}
          disabled={!canSend || !onPhoto}
          aria-label="Отправить фото"
          title="Прикрепить фото"
        >
          <Icon name="photo" size={20} />
        </button>
        <button
          type="button"
          className={`hw-iconbtn hw-iconbtn--small${emojiOpen ? ' is-active' : ''}`}
          onClick={onToggleEmoji}
          aria-pressed={emojiOpen}
          aria-label="Эмодзи"
          title="Эмодзи"
        >
          <Icon name="emoji" size={20} />
        </button>
        <textarea
          className="hw-chatinput"
          value={draft}
          onChange={(event) => onDraft(event.target.value)}
          onKeyDown={onKeyDown}
          rows={1}
          maxLength={4000}
          placeholder="Сообщение…"
          aria-label="Сообщение"
        />
        <button
          type="button"
          className="hw-send"
          onClick={onSend}
          disabled={!canSend || draft.trim().length === 0}
          aria-label="Отправить"
        >
          <Icon name="send" size={20} />
        </button>
      </div>
    </section>
  );
}
