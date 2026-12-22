import { useLayoutEffect, useRef } from 'react';
import { Icon } from '../../app/icons';
import { PlaybackControls, type PlaybackControlActions } from '../../app/PlaybackControls';
import { usePlaybackPosition, type PlaybackPosition } from '../../app/playbackPosition';
import { observeVideoWindow, type VideoWindowRect } from './videoWindowGeometry';
import { SiteQualityOptions } from '../site/quality/SiteQuality';
import type { SiteQualityController } from '../site/quality/useSiteQuality';

export type { VideoWindowRect } from './videoWindowGeometry';

interface VideoWindowProps {
  /** На странице нашлось видео: в окне показывается кадр сайта. */
  found: boolean;
  sourceSelected?: boolean;
  canResume?: boolean;
  loadFailed?: boolean;
  playing: boolean;
  time: number;
  position?: PlaybackPosition;
  duration: number;
  rate: number;
  videoWidth?: number;
  videoHeight?: number;
  title: string;
  isHost: boolean;
  /** Управление доступно (гость в режиме B смотрит без кнопок). */
  viewOnly: boolean;
  controlsOpen: boolean;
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
  onToggleFullscreen?: () => void;
  quality?: SiteQualityController;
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
  sourceSelected = false,
  canResume = false,
  loadFailed = false,
  playing,
  time,
  position,
  duration,
  rate,
  videoWidth = 0,
  videoHeight = 0,
  title,
  isHost,
  viewOnly,
  controlsOpen,
  browserAvailable,
  fullscreen = false,
  onRect,
  onTap,
  onToggleControls,
  onTogglePlay,
  playbackActions,
  onSearch,
  onToggleFullscreen,
  quality,
}: VideoWindowProps) {
  const boxRef = useRef<HTMLDivElement>(null);
  const controlsVisible = found && controlsOpen && !viewOnly;
  const showResume = canResume && sourceSelected && !loadFailed && !playing && !viewOnly;
  const currentTime = usePlaybackPosition(position, controlsVisible, time);

  // Read the committed layout before painting the hole, including when only the fullscreen class changed.
  useLayoutEffect(() => {
    const element = boxRef.current;
    return element ? observeVideoWindow(element, onRect) : undefined;
  }, [onRect, fullscreen]);

  return (
    <div
      ref={boxRef}
      className={`hw-videowindow${found ? ' is-found' : sourceSelected && !loadFailed ? ' is-loading' : ' is-empty'}${
        controlsVisible ? ' has-controls' : ''
      }${fullscreen ? ' is-fullscreen' : ''}`}
      data-hw-region="videowindow"
      style={!fullscreen && found && Number.isFinite(videoWidth) && Number.isFinite(videoHeight) &&
        videoWidth > 0 && videoHeight > 0 ? { aspectRatio: `${videoWidth} / ${videoHeight}` } : undefined}
      onClick={() => {
        if (!found) {
          if (showResume) {
            onTogglePlay();
          } else if (browserAvailable) {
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
        <div className="hw-videowindow-empty" role={sourceSelected ? 'status' : undefined}>
          {showResume ? (
            <button type="button" className="hw-primary hw-primary--compact"
              onClick={(event) => {
                event.stopPropagation();
                onTogglePlay();
              }}>
              <Icon name="play" size={16} /> Продолжить
            </button>
          ) : (
            <>
              <span className="hw-videowindow-mark">
                <Icon name={sourceSelected ? 'video' : isHost ? 'search' : 'video'} size={30} />
              </span>
              <strong>{loadFailed ? 'Страница не загрузилась' : sourceSelected ? 'Загружаем видео…' : isHost ? 'Найдите видео' : 'Ждём видео от хоста'}</strong>
              <p>
                {loadFailed ? 'Откройте ошибку в верхней панели, чтобы увидеть причину и повторить загрузку.' : sourceSelected ? 'Страница открыта. Ждём готовности плеера.' : isHost
                  ? 'Откройте ролик на сайте и нажмите «Смотреть в комнате».'
                  : 'Хост выбирает сайт и ролик. Видео появится здесь автоматически.'}
              </p>
              {!sourceSelected && isHost && browserAvailable ? (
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
            </>
          )}
        </div>
      )}

      {found && (
        <>
          {controlsVisible && (
            <div className="hw-videowindow-top">
              <span className="hw-videowindow-title" dir="auto" title={title || undefined}>{title || 'Видео'}</span>
              <button type="button" className="hw-playback-tool" onClick={(event) => {
                event.stopPropagation();
                onToggleControls();
              }} aria-label="Скрыть панель"><Icon name="chevron-down" size={20} /></button>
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
            <PlaybackControls time={currentTime} duration={duration} rate={rate} actions={playbackActions}
              onOpenQuality={quality?.enabled ? quality.show : undefined}
              qualityNote={quality?.enabled ? undefined : 'Недоступно для этого видео'}
              qualityLabel={quality?.state?.options.find((option) => option.id ===
                (quality.state?.selected ?? quality.state?.current))?.label}
              qualityOpen={quality?.open}
              onCloseQuality={quality?.dismiss}
              qualityContent={quality && <SiteQualityOptions controller={quality} />}
              onToggleControls={onToggleControls}
              menu={<>
                {onToggleFullscreen && <button type="button" className="hw-playback-tool" onClick={onToggleFullscreen}
                  aria-label={fullscreen ? 'Выйти из полного экрана' : 'На весь экран'}>
                  <Icon name={fullscreen ? 'minimize' : 'maximize'} size={20} />
                </button>}
              </>}
            >
                <button
                  type="button"
                  className="hw-videowindow-playbtn"
                  onClick={onTogglePlay}
                  aria-label={playing ? 'Пауза' : 'Играть'}
                >
                  <Icon name={playing ? 'pause' : 'play'} size={24} />
                </button>
            </PlaybackControls>
          )}
        </>
      )}
    </div>
  );
}
