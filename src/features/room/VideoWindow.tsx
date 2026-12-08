import { useLayoutEffect, useRef } from 'react';
import { Icon } from '../../app/icons';
import { PlaybackControls, type PlaybackControlActions } from '../../app/PlaybackControls';
import { SiteQualityButton } from '../site/quality/SiteQuality';
import { observeVideoWindow, type VideoWindowRect } from './videoWindowGeometry';

export type { VideoWindowRect } from './videoWindowGeometry';

interface VideoWindowProps {
  /** На странице нашлось видео: в окне показывается кадр сайта. */
  found: boolean;
  playing: boolean;
  time: number;
  duration: number;
  rate: number;
  title: string;
  isHost: boolean;
  /** Управление доступно (гость в режиме B смотрит без кнопок). */
  viewOnly: boolean;
  controlsOpen: boolean;
  queueCount: number;
  browserAvailable: boolean;
  /** Полноэкранный просмотр: окно занимает весь экран комнаты. */
  fullscreen?: boolean;
  onRect: (rect: VideoWindowRect | null) => void;
  /** Тап по окну: открыть поиск (пусто) или показать/скрыть панель. */
  onTap: () => void;
  onToggleControls: () => void;
  onTogglePlay: () => void;
  playbackActions: PlaybackControlActions;
  onSearch: () => void;
  onQueue: () => void;
  onAddToQueue: () => void;
  onToggleFullscreen?: () => void;
  onOpenQuality?: () => void;
}

/**
 * Видео-окно комнаты (этап 8).
 *
 * Кадр сайта живёт в нативном WebView под React: page-hook выносит <video> в
 * прямоугольник этого окна (setWindow), поэтому React рисует только рамку,
 * заголовок и управление. Тап по окну без видео открывает поиск, с видео —
 * показывает панель управления, как в YouTube.
 */
export function VideoWindow({
  found,
  playing,
  time,
  duration,
  rate,
  title,
  isHost,
  viewOnly,
  controlsOpen,
  queueCount,
  browserAvailable,
  fullscreen = false,
  onRect,
  onTap,
  onToggleControls,
  onTogglePlay,
  playbackActions,
  onSearch,
  onQueue,
  onAddToQueue,
  onToggleFullscreen,
  onOpenQuality,
}: VideoWindowProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const controlsVisible = found && controlsOpen && !viewOnly;

  // Read the committed layout before painting the hole, including when only the fullscreen class changed.
  useLayoutEffect(() => {
    const element = boxRef.current;
    return element ? observeVideoWindow(element, onRect) : undefined;
  }, [onRect, fullscreen]);

  return (
    <div
      ref={boxRef}
      className={`hw-videowindow${found ? ' is-found' : ' is-empty'}${
        controlsVisible ? ' has-controls' : ''
      }${fullscreen ? ' is-fullscreen' : ''}`}
      data-hw-region="videowindow"
      onClick={() => {
        if (!found) {
          if (browserAvailable) {
            onSearch();
          } else {
            onTap();
          }
          return;
        }
        onTap();
      }}
      role="group"
      aria-label="Окно видео комнаты"
    >
      {!found && (
        <div className="hw-videowindow-empty">
          <span className="hw-videowindow-mark">
            <Icon name={isHost ? 'search' : 'video'} size={30} />
          </span>
          <strong>{isHost ? 'Найдите видео' : 'Ждём видео от хоста'}</strong>
          <p>
            {isHost
              ? 'Откройте ролик на сайте и нажмите «Смотреть в комнате».'
              : 'Хост выбирает сайт и ролик. Видео появится здесь автоматически.'}
          </p>
          {isHost && browserAvailable ? (
            <button
              type="button"
              className="hw-primary hw-primary--compact"
              onClick={(event) => {
                event.stopPropagation();
                onSearch();
              }}
            >
              <Icon name="search" size={16} /> Найти видео
            </button>
          ) : null}
        </div>
      )}

      {found && (
        <>
          {controlsVisible && (
            <div className="hw-videowindow-top">
              <span className="hw-videowindow-title" dir="auto" title={title || undefined}>{title || 'Видео'}</span>
              {onOpenQuality && <SiteQualityButton onOpen={onOpenQuality} />}
              {onToggleFullscreen ? (
                <button
                  type="button"
                  className="hw-videowindow-chip hw-videowindow-fullbtn"
                  onClick={(event) => {
                    event.stopPropagation();
                    onToggleFullscreen();
                  }}
                  aria-label={fullscreen ? 'Выйти из полного экрана' : 'На весь экран'}
                  title={fullscreen ? 'Свернуть' : 'На весь экран'}
                >
                  <Icon name={fullscreen ? 'minimize' : 'maximize'} size={14} />
                </button>
              ) : null}
              {queueCount > 0 ? (
                <button
                  type="button"
                  className="hw-videowindow-chip"
                  onClick={(event) => {
                    event.stopPropagation();
                    onQueue();
                  }}
                  aria-label="Очередь видео"
                >
                  <Icon name="list" size={13} /> {queueCount}
                </button>
              ) : null}
            </div>
          )}

          {!playing && !controlsVisible && !viewOnly ? (
            <button
              type="button"
              className="hw-videowindow-play"
              onClick={(event) => {
                event.stopPropagation();
                onTogglePlay();
              }}
              aria-label="Играть"
            >
              <Icon name="play" size={34} />
            </button>
          ) : null}

          {controlsVisible && (
            <PlaybackControls time={time} duration={duration} rate={rate} actions={playbackActions}>
              <div className="hw-videowindow-row">
                <button
                  type="button"
                  className="hw-iconbtn hw-iconbtn--small"
                  onClick={onSearch}
                  aria-label="Найти другое видео"
                  title="Найти видео"
                >
                  <Icon name="search" size={18} />
                </button>
                <button
                  type="button"
                  className="hw-videowindow-playbtn"
                  onClick={onTogglePlay}
                  aria-label={playing ? 'Пауза' : 'Играть'}
                >
                  <Icon name={playing ? 'pause' : 'play'} size={22} />
                </button>
                {isHost && (
                  <button
                    type="button"
                    className="hw-iconbtn hw-iconbtn--small"
                    onClick={onAddToQueue}
                    aria-label="Добавить в очередь"
                    title="В очередь"
                  >
                    <Icon name="plus" size={18} />
                  </button>
                )}
                <button
                  type="button"
                  className="hw-iconbtn hw-iconbtn--small"
                  onClick={onQueue}
                  aria-label="Очередь видео"
                  title="Очередь"
                >
                  <Icon name="list" size={18} />
                </button>
                <button
                  type="button"
                  className="hw-iconbtn hw-iconbtn--small"
                  onClick={onToggleControls}
                  aria-label="Скрыть панель"
                  title="Скрыть"
                >
                  <Icon name="chevron-down" size={18} />
                </button>
              </div>
            </PlaybackControls>
          )}
        </>
      )}
    </div>
  );
}
