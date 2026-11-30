import { useEffect, useState } from 'react';
import { Icon } from '../../app/icons';
import { useChatStore, type TypingPeer } from '../../stores/chat';
import { Avatar } from '../profile/Avatar';
import { subscribeFullscreenChat, type FullscreenChatPreview } from './fullscreenChat';
import { useRoomChatAvatarResolver } from './roomChatAvatars';
import './fullscreenChat.css';

const EMPTY_TYPING: Record<string, TypingPeer> = {};

/** Пассивный слой: не добавляет целей фокуса или нативных зон касания. */
export function FullscreenChatNotice({
  roomCode,
  selfUserId,
}: {
  roomCode: string;
  selfUserId: string;
}) {
  const [preview, setPreview] = useState<FullscreenChatPreview | null>(null);
  const avatarFor = useRoomChatAvatarResolver();
  const typing = useChatStore((state) => state.roomCode === roomCode ? state.typing : EMPTY_TYPING);

  useEffect(() => subscribeFullscreenChat(roomCode, selfUserId, setPreview), [roomCode, selfUserId]);

  const names = Object.entries(typing)
    .filter(([userId]) => userId !== selfUserId)
    .map(([, peer]) => peer.name);
  const typingLine = names.length === 1 ? `${names[0]} печатает…` : `Печатают: ${names.join(', ')}`;

  return (
    <div className="hw-fullscreen-chat">
      <div role="status" aria-live="polite" aria-atomic="true">
        {preview && (
          <div className="hw-fullscreen-chat__card" key={preview.id}>
            <Avatar
              {...avatarFor({ from: preview.authorId, name: preview.author, color: preview.color })}
              size={26}
            />
            <div className="hw-fullscreen-chat__lines">
              <strong dir="auto">{preview.author}</strong>
              <span dir="auto">{preview.text}</span>
            </div>
          </div>
        )}
      </div>
      {!preview && names.length > 0 && (
        <div className="hw-fullscreen-chat__card hw-fullscreen-chat__card--typing">
          <Icon name="chat" size={16} />
          <span dir="auto">{typingLine}</span>
        </div>
      )}
    </div>
  );
}
