import { Icon } from '../../app/icons';
import type { ChatMessage } from '../../net/protocol';
import { Avatar } from '../profile/Avatar';
import { useRoomChatAvatarResolver } from './roomChatAvatars';

export interface VoiceView {
  supported: boolean;
  active: boolean;
  muted: boolean;
  /** Уровень микрофона 0…1. */
  level: number;
  /** Кто сейчас говорит (имена). */
  speaking: string[];
  busy: boolean;
  canStart: boolean;
  unavailableReason?: string;
}

interface ChatDockProps {
  lastMessage: ChatMessage | null;
  voice: VoiceView;
  onToggleMic: () => void;
}

function lastMessageText(message: ChatMessage | null): string {
  if (!message) {
    return 'Чат комнаты — напишите первым';
  }
  if (message.kind === 'image') {
    return message.pending ? 'Фото передаётся…' : '📷 Фото';
  }
  return message.text ?? '';
}

/** Нижний док комнаты: микрофон и строка последнего сообщения. */
export function ChatDock({ lastMessage, voice, onToggleMic }: ChatDockProps) {
  const micLabel = voice.unavailableReason ?? (voice.active
    ? voice.muted
      ? 'Включить микрофон'
      : 'Выключить микрофон'
    : 'Включить голос');
  const speaker = voice.speaking.filter(Boolean);
  const avatarFor = useRoomChatAvatarResolver();

  return (
    <div className="hw-chatdock" data-hw-region="chatdock">
      <button
        type="button"
        className={`hw-mic${voice.active ? ' is-on' : ''}${voice.muted ? ' is-muted' : ''}`}
        onClick={onToggleMic}
        disabled={!voice.supported || voice.busy || (!voice.active && !voice.canStart)}
        aria-pressed={voice.active && !voice.muted}
        aria-label={micLabel}
        title={voice.supported || voice.unavailableReason ? micLabel : 'Микрофон недоступен в этой среде'}
      >
        <Icon name={voice.muted || !voice.active ? 'mic-off' : 'mic'} size={18} />
        <span
          className="hw-mic-level"
          style={{ transform: `scaleX(${voice.active && !voice.muted ? Math.max(0.06, voice.level) : 0.06})` }}
          aria-hidden="true"
        />
      </button>

      <div className="hw-lastmsg">
        {speaker.length > 0 ? (
          <span className="hw-speakline">
            <span className="hw-speaking-dot" aria-hidden="true" />
            {speaker.length === 1 ? `Говорит ${speaker[0]}` : `Говорят: ${speaker.join(', ')}`}
          </span>
        ) : (
          <>
            {lastMessage && <Avatar {...avatarFor(lastMessage)} size={22} />}
            <span className="hw-lastmsg-text" dir="auto">
              {lastMessage && (
                <>
                  <b style={{ color: lastMessage.self ? undefined : lastMessage.color }}>
                    {lastMessage.self ? 'Вы' : lastMessage.name}:
                  </b>{' '}
                </>
              )}
              {lastMessageText(lastMessage)}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
