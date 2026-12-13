import { memo, type ComponentProps } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useChatStore } from '../../stores/chat';
import { ChatPanel } from './ChatPanel';
import { FloatingReactions } from './Reactions';

type ChatActions = Pick<ComponentProps<typeof ChatPanel>,
  'onDraft' | 'onSend' | 'onPhoto' | 'onRetry' | 'onCancelTransfer' | 'onOpenImage' |
  'onEmoji' | 'onReact' | 'onToggleSaveHistory'>;

const toggleEmoji = () => {
  const chat = useChatStore.getState();
  chat.setEmojiOpen(!chat.emojiOpen);
};

export const RoomChat = memo(function RoomChat({ connected, ...actions }: ChatActions & { connected: boolean }) {
  const chat = useChatStore(useShallow((state) => ({
    messages: state.messages,
    images: state.images,
    draft: state.draft,
    emojiOpen: state.emojiOpen,
    recents: state.recents,
    saveHistory: state.saveHistory,
    notice: state.notice,
  })));
  const typingNames = useChatStore(useShallow((state) => Object.values(state.typing).map((peer) => peer.name)));

  return <ChatPanel {...chat} {...actions} typingNames={typingNames} canSend={connected}
    notice={chat.notice ?? (!connected ? 'Отправка доступна после подключения' : null)} onToggleEmoji={toggleEmoji} />;
});

export const RoomReactions = memo(function RoomReactions() {
  const reactions = useChatStore((state) => state.reactions);
  const dropReaction = useChatStore((state) => state.dropReaction);
  return <FloatingReactions reactions={reactions} onDone={dropReaction} />;
});
