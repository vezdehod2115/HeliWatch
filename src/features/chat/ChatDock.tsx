import { memo, useMemo } from 'react';
import { useStore, type StoreApi } from 'zustand';
import { Icon } from '../../app/icons';
import { isVoiceSupported } from '../../media/voice';
import { isRelayVoiceSupported } from '../../media/relayVoice';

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
  voice: VoiceView;
  onToggleMic: () => void;
}

export const RoomVoiceDock = memo(function RoomVoiceDock({
  level, active, muted, busy, relayRoom, canStart, speaking, onToggleMic, meterVisible,
}: Omit<ChatDockProps, 'voice'> & Pick<VoiceView, 'active' | 'muted' | 'busy' | 'canStart'> & {
  relayRoom: boolean;
  speaking: Record<string, string>;
  level: Pick<StoreApi<number>, 'getState' | 'getInitialState' | 'subscribe'>;
  meterVisible: boolean;
}) {
  const micOn = meterVisible && active && !muted;
  const meter = useStore(level, (value) => micOn ? Math.max(0.06, value) : 0.06);
  const relaySupported = useMemo(() => !relayRoom || isRelayVoiceSupported(), [relayRoom]);
  const unavailableReason = relaySupported ? undefined : 'Голос через реле недоступен в этой версии Android WebView';
  return <ChatDock voice={{ active, muted, busy, canStart, supported: relaySupported && isVoiceSupported(),
    unavailableReason, level: meter, speaking: Object.values(speaking) }} onToggleMic={onToggleMic} />;
});

/** Однострочное состояние голоса и кнопка микрофона под чатом. */
export function ChatDock({ voice, onToggleMic }: ChatDockProps) {
  const micLabel = voice.unavailableReason ?? (voice.active
    ? voice.muted
      ? 'Включить микрофон'
      : 'Выключить микрофон'
    : 'Включить голос');
  const speaker = voice.speaking.filter(Boolean);
  const micOn = voice.active && !voice.muted;
  const status = !voice.supported
    ? voice.unavailableReason ?? 'Микрофон недоступен'
    : voice.busy
      ? 'Подключаем микрофон…'
      : !voice.canStart && !voice.active
        ? 'Голос появится после подключения'
        : micOn
          ? 'Вас слышат участники'
          : voice.active
            ? 'Микрофон выключен'
            : 'Голосовой чат';

  return (
    <div className={`hw-chatdock${micOn ? ' is-live' : ''}`} data-hw-region="chatdock">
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

      <div className="hw-voice-copy" role="status">
        <strong className={speaker.length > 0 ? 'hw-speakline' : undefined}>
          {speaker.length > 0 && <span className="hw-speaking-dot" aria-hidden="true" />}
          <span>{speaker.length === 1 ? `Говорит ${speaker[0]}` : speaker.length > 1 ? `Говорят: ${speaker.join(', ')}` : status}</span>
        </strong>
      </div>
    </div>
  );
}
