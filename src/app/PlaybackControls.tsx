import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon } from './icons';
import { RangeInput } from './RangeInput';
import { formatTime, type PlaybackView } from './playback';

export interface PlaybackControlActions {
  settingsOpen?: boolean;
  onSettingsOpenChange?: (open: boolean) => void;
  onSeekTo: (seconds: number) => void;
  onSeekBy: (seconds: number) => void;
  onRate: (rate: number) => void;
  onSyncToMe?: () => void;
  /** Приостанавливаем скрытие на время удержания ползунка. */
  onHold?: () => void;
  /** Продлеваем показ панели после взаимодействия с управлением. */
  onInteract: () => void;
}

interface PlaybackControlsProps extends Pick<PlaybackView, 'time' | 'duration' | 'rate'> {
  actions: PlaybackControlActions;
  children: ReactNode;
  onToggleControls?: () => void;
  menu?: ReactNode;
  leadingMenu?: ReactNode;
  onOpenQuality?: () => void;
  qualityNote?: string;
  qualityLabel?: string;
  qualityOpen?: boolean;
  qualityContent?: ReactNode;
  onCloseQuality?: () => void;
}

const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2];

/** Одинаковое управление сайтом и файлом: перемотка вокруг play, настройки отдельно. */
export function PlaybackControls({ time, duration, rate, actions, children, onToggleControls, menu, leadingMenu, onOpenQuality, qualityNote, qualityLabel, qualityOpen = false, qualityContent, onCloseQuality }: PlaybackControlsProps) {
  const [dragValue, setDragValue] = useState<number | null>(null);
  const [localSettingsOpen, setLocalSettingsOpen] = useState(false);
  const settingsOpen = actions.settingsOpen ?? localSettingsOpen;
  const setSettingsOpen = actions.onSettingsOpenChange ?? setLocalSettingsOpen;
  const interactRef = useRef(actions.onInteract);
  interactRef.current = actions.onInteract;
  const closeRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const pointerHeld = useRef(false);
  const interact = () => {
    if (!pointerHeld.current) actions.onInteract();
  };
  const maxDuration = Number.isFinite(duration) && duration > 0 ? duration : 0;
  const shownTime = dragValue ?? (Number.isFinite(time) ? time : 0);
  const seekValue = Math.max(0, Math.min(maxDuration, shownTime));
  const currentRate = Number.isFinite(rate) && rate > 0 ? Math.round(rate * 100) / 100 : 1;
  const commitSeek = () => {
    if (dragValue !== null && maxDuration > 0) actions.onSeekTo(seekValue);
    setDragValue(null);
  };

  useEffect(() => {
    const release = () => {
      if (!pointerHeld.current) return;
      pointerHeld.current = false;
      interactRef.current();
    };
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, []);

  useEffect(() => {
    if (!settingsOpen) return;
    const previous = document.activeElement;
    closeRef.current?.focus({ preventScroll: true });
    interactRef.current();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
    };
  }, [settingsOpen]);

  useEffect(() => {
    if (!settingsOpen) return;
    panelRef.current?.scrollTo(0, 0);
    closeRef.current?.focus({ preventScroll: true });
  }, [settingsOpen, qualityOpen]);

  const closeSettings = () => {
    onCloseQuality?.();
    setSettingsOpen(false);
  };

  return (
    <div
      className="hw-videowindow-controls"
      onClick={(event) => {
        event.stopPropagation();
        if (event.target instanceof Element && !event.target.closest('button, input, select, label, [role="dialog"]')) {
          closeSettings();
          onToggleControls?.();
        }
      }}
      onPointerDownCapture={() => {
        pointerHeld.current = true;
        actions.onHold?.();
      }}
      onFocusCapture={interact}
      onKeyDownCapture={interact}
      onChangeCapture={interact}
    >
      <div className="hw-playback-main">
        <button type="button" className="hw-playback-skip" onClick={() => actions.onSeekBy(-10)} aria-label="Назад на 10 секунд">
          <Icon name="rewind10" size={28} />
        </button>
        {children}
        <button type="button" className="hw-playback-skip" onClick={() => actions.onSeekBy(10)} aria-label="Вперёд на 10 секунд">
          <Icon name="forward10" size={28} />
        </button>
      </div>
      <div className="hw-playback-bottom">
        <RangeInput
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
          aria-valuetext={`${formatTime(shownTime)} из ${maxDuration > 0 ? formatTime(maxDuration) : 'неизвестной длительности'}`}
        />
        <div className="hw-playback-toolbar">
          <span className="hw-playback-time">{formatTime(shownTime)} <span>/ {maxDuration > 0 ? formatTime(maxDuration) : 'Эфир'}</span></span>
          {leadingMenu}
          <button
            type="button"
            className="hw-playback-tool"
            onClick={() => setSettingsOpen(true)}
            aria-label="Настройки воспроизведения"
            title="Настройки: качество, скорость и синхронизация"
            aria-haspopup="dialog"
            aria-expanded={settingsOpen}
          >
            {currentRate !== 1 && <span>{currentRate}×</span>}
            <Icon name="settings" size={19} />
          </button>
          {menu}
        </div>
      </div>
      {settingsOpen && (
        <div
          className="hw-playback-settings"
          role="dialog"
          aria-modal="true"
          aria-label={qualityOpen ? 'Качество видео' : 'Настройки воспроизведения'}
          data-hw-region="playbacksettings"
          data-hw-block
          onClick={(event) => {
            event.stopPropagation();
            if (event.target === event.currentTarget) {
              closeSettings();
              onToggleControls?.();
            }
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              if (qualityOpen) onCloseQuality?.();
              else closeSettings();
            } else if (event.key === 'Tab') {
              const controls = event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), select');
              const first = controls[0];
              const last = controls[controls.length - 1];
              if (event.shiftKey && event.target === first) {
                event.preventDefault(); last?.focus();
              } else if (!event.shiftKey && event.target === last) {
                event.preventDefault(); first?.focus();
              }
            }
          }}
        >
          <div ref={panelRef} className="hw-playback-settings-card">
            <header className="hw-playback-settings-head">
              {qualityOpen && <button type="button" className="hw-iconbtn" onClick={onCloseQuality} aria-label="Назад к настройкам"><Icon name="back" size={20} /></button>}
              <h2>{qualityOpen ? 'Качество видео' : 'Настройки'}</h2>
              <button ref={closeRef} type="button" className="hw-iconbtn" onClick={closeSettings} aria-label="Закрыть настройки воспроизведения"><Icon name="close" /></button>
            </header>
            {qualityOpen ? qualityContent : <>
            {(onOpenQuality || qualityNote) && <button type="button" className="hw-playback-menurow" disabled={!onOpenQuality}
              title={qualityNote}
              aria-label="Качество видео" onClick={() => {
                onOpenQuality?.();
              }}>
              <span>Качество</span>
              <span className="hw-playback-menuvalue">{qualityLabel ?? (onOpenQuality ? 'Выбрать' : 'Исходное')}</span>
              {onOpenQuality && <Icon name="forward" size={16} />}
            </button>}
            <label className="hw-playback-setting">
              <span>Скорость</span>
              <select className="hw-field" value={currentRate} aria-label="Скорость воспроизведения" onChange={(event) => {
                const next = Number(event.currentTarget.value);
                if (PLAYBACK_RATES.includes(next)) actions.onRate(next);
              }}>
                {!PLAYBACK_RATES.includes(currentRate) && <option value={currentRate} disabled>{currentRate}×</option>}
                {PLAYBACK_RATES.map((value) => <option key={value} value={value}>{value}×</option>)}
              </select>
            </label>
            {actions.onSyncToMe && <button type="button" className="hw-playback-menurow" onClick={() => {
              actions.onSyncToMe?.();
              setSettingsOpen(false);
            }} aria-label="Синхронизировать всех ко мне">
              <Icon name="sync" size={18} />
              <span>Синхронизировать со мной</span>
            </button>}
            </>}
          </div>
        </div>
      )}
    </div>
  );
}
