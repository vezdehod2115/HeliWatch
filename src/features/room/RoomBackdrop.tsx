import type { CSSProperties } from 'react';
import type { VideoWindowRect } from './VideoWindow';

interface RoomBackdropProps {
  /** Прямоугольник видео-окна: всё остальное закрывается градиентом. */
  hole: VideoWindowRect | null;
}

function tileStyle(
  x: number,
  y: number,
  edges: Pick<CSSProperties, 'right' | 'bottom' | 'width' | 'height'>,
): CSSProperties {
  // Эти же координаты сдвигают фон, чтобы на стыках не было видно границ.
  return { '--hw-backdrop-x': `${x}px`, '--hw-backdrop-y': `${y}px`, ...edges } as CSSProperties;
}

/**
 * Непрозрачный фон комнаты (этап 8.2).
 *
 * Сайт живёт в нативном WebView под прозрачным React-слоем, и раньше его
 * содержимое просвечивало в щелях между панелями (например, внизу под
 * свёрнутым плеером). Теперь экран покрыт единым фоновым градиентом, а прозрачным
 * остаётся только прямоугольник видео-окна — и то лишь когда на странице
 * реально найдено видео. Четыре панели вместо `clip-path` — так проще и
 * надёжнее в старых WebView.
 */
export function RoomBackdrop({ hole }: RoomBackdropProps) {
  if (!hole) {
    return <div className="hw-room-backdrop is-full" data-hw-block aria-hidden="true" />;
  }
  const top = Math.max(0, Math.round(hole.y));
  const left = Math.max(0, Math.round(hole.x));
  const width = Math.max(0, Math.round(hole.w));
  const height = Math.max(0, Math.round(hole.h));
  return (
    <>
      <div
        className="hw-room-backdrop"
        data-hw-block
        aria-hidden="true"
        style={tileStyle(0, 0, { right: 0, height: top })}
      />
      <div
        className="hw-room-backdrop"
        data-hw-block
        aria-hidden="true"
        style={tileStyle(0, top + height, { right: 0, bottom: 0 })}
      />
      <div
        className="hw-room-backdrop"
        data-hw-block
        aria-hidden="true"
        style={tileStyle(0, top, { width: left, height })}
      />
      <div
        className="hw-room-backdrop"
        data-hw-block
        aria-hidden="true"
        style={tileStyle(left + width, top, { right: 0, height })}
      />
    </>
  );
}
