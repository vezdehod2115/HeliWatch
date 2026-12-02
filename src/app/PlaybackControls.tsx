import { useState, type CSSProperties, type ReactNode } from 'react';
import { formatTime, type PlaybackView } from './playback';

export interface PlaybackControlActions {
  onSeekTo: (seconds: number) => void;
  onSeekBy: (seconds: number) => void;
  onRate: (rate: number) => void;
  onSyncToMe?: () => void;
  /** Не даём панели исчезнуть, пока пользователь тянет ползунок или выбирает скорость. */
  onInteract: () => void;
}

interface PlaybackControlsProps extends Pick<PlaybackView, 'time' | 'duration' | 'rate'> {
  actions: PlaybackControlActions;
  children: ReactNode;
}

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5];

/** Общая часть управления поверх видео сайта и файла: время, скорость, синхронизация. */
export function PlaybackControls({ time, duration, rate, actions, children }: PlaybackControlsProps) {
  const [dragValue, setDragValue] = useState<number | null>(null);
  const maxDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const shownTime = dragValue ?? (Number.isFinite(time) ? time : 0);
  const seekValue = Math.max(0, Math.min(maxDuration, shownTime));
  const currentRate = Number.isFinite(rate) && rate > 0 ? Math.round(rate * 100) / 100 : 1;
  const commitSeek = () => {
    if (dragValue !== null && maxDuration > 0) actions.onSeekTo(seekValue);
    setDragValue(null);
  };

  return (
    <div
      className="hw-videowindow-controls"
      onClick={(event) => event.stopPropagation()}
      onPointerDownCapture={actions.onInteract}
      onFocusCapture={actions.onInteract}
    >
      {children}
      <div className="hw-videowindow-seek">
        <span>{formatTime(shownTime)}</span>
        <input
          type="range"
          className="hw-seek"
          min={0}
          max={maxDuration}
          step={0.1}
          value={seekValue}
          disabled={maxDuration <= 0}
          onChange={(event) => setDragValue(Number(event.target.value))}
          onPointerUp={commitSeek}
          onPointerCancel={() => setDragValue(null)}
          onKeyUp={commitSeek}
          onBlur={commitSeek}
          aria-label="Перемотка видео"
          style={{
            '--hw-seek-progress': `${maxDuration > 0 ? (seekValue / maxDuration) * 100 : 0}%`,
          } as CSSProperties}
        />
        <span>{maxDuration > 0 ? formatTime(maxDuration) : '—'}</span>
      </div>
      <div className="hw-videowindow-row hw-videowindow-row--sub">
        <button type="button" className="hw-tbtn" onClick={() => actions.onSeekBy(-10)} aria-label="Назад на 10 секунд">
          −10 с
        </button>
        <button type="button" className="hw-tbtn" onClick={() => actions.onSeekBy(10)} aria-label="Вперёд на 10 секунд">
          +10 с
        </button>
        <select
          className="hw-tbtn hw-player-rate"
          value={currentRate}
          aria-label="Скорость воспроизведения"
          title="Скорость воспроизведения"
          onChange={(event) => {
            const next = Number(event.currentTarget.value);
            if (PLAYBACK_RATES.includes(next)) actions.onRate(next);
          }}
        >
          {!PLAYBACK_RATES.includes(currentRate) && <option value={currentRate} disabled>{currentRate}×</option>}
          {PLAYBACK_RATES.map((value) => <option key={value} value={value}>{value}×</option>)}
        </select>
        {actions.onSyncToMe && (
          <button
            type="button"
            className="hw-tbtn"
            onClick={actions.onSyncToMe}
            aria-label="Синхронизировать всех ко мне"
            title="Синхронизировать всех ко мне"
          >
            Ко мне
          </button>
        )}
      </div>
    </div>
  );
}
