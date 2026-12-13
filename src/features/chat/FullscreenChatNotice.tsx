import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Icon } from '../../app/icons';
import { useChatStore } from '../../stores/chat';
import { Avatar } from '../profile/Avatar';
import { subscribeFullscreenChat, type FullscreenChatPreview } from './fullscreenChat';
import { useRoomChatAvatarResolver } from './roomChatAvatars';
import './fullscreenChat.css';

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
  const names = useChatStore(useShallow((state) => state.roomCode === roomCode
    ? Object.entries(state.typing).filter(([userId]) => userId !== selfUserId).map(([, peer]) => peer.name)
    : []));

  useEffect(() => subscribeFullscreenChat(roomCode, selfUserId, setPreview), [roomCode, selfUserId]);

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
