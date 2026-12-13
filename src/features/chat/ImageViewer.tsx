import { useEffect, useLayoutEffect, useRef, useState, type TouchEvent, type MouseEvent, type WheelEvent } from 'react';
import { Icon } from '../../app/icons';
import { retainChatImage } from '../../stores/chat';
import { clampImageTransform, INITIAL_IMAGE_TRANSFORM, zoomImageFrom, type ImagePoint, type ImageTransform } from './imageZoom';

interface ImageViewerProps {
  url: string;
  onClose: () => void;
}

/**
 * Полноэкранный просмотр фото из чата: тап-регион `imageviewer` перекрывает всё,
 * Два пальца/двойной тап увеличивают, один палец перемещает увеличенное фото.
 * Свайп вниз закрывает только при обычном масштабе.
 */
export function ImageViewer({ url, onClose }: ImageViewerProps) {
  const [zoomed, setZoomed] = useState(false);
  const transform = useRef<ImageTransform>({ ...INITIAL_IMAGE_TRANSFORM });
  const gesture = useRef<{
    start: ImageTransform; point: ImagePoint; distance: number; pinch: boolean; tap: boolean;
  } | null>(null);
  const swipe = useRef(0);
  const lastTap = useRef<{ at: number; point: ImagePoint } | null>(null);
  const imageRef = useRef<HTMLImageElement>(null);
  const viewerRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => retainChatImage(url), [url]);

  const apply = (value: ImageTransform): void => {
    const image = imageRef.current, viewer = viewerRef.current;
    if (!image || !viewer) return;
    const next = clampImageTransform(value, { width: image.clientWidth, height: image.clientHeight },
      { width: viewer.clientWidth, height: viewer.clientHeight });
    transform.current = next;
    image.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.scale})`;
    setZoomed(next.scale > 1);
  };

  const localPoint = (clientX: number, clientY: number): ImagePoint => {
    const image = imageRef.current!, rect = viewerRef.current!.getBoundingClientRect();
    return { x: clientX - (rect.left + image.offsetLeft + image.clientWidth / 2),
      y: clientY - (rect.top + image.offsetTop + image.clientHeight / 2) };
  };

  const toggleZoom = (point: ImagePoint): void => {
    apply(transform.current.scale > 1 ? INITIAL_IMAGE_TRANSFORM : zoomImageFrom(transform.current, point, point, 2.5));
    lastTap.current = null;
  };

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    transform.current = { ...INITIAL_IMAGE_TRANSFORM };
    gesture.current = lastTap.current = null;
    swipe.current = 0;
    setZoomed(false);
    if (imageRef.current) imageRef.current.style.transform = '';
  }, [url]);

  useEffect(() => {
    const reset = () => {
      transform.current = { ...INITIAL_IMAGE_TRANSFORM };
      gesture.current = lastTap.current = null;
      swipe.current = 0;
      setZoomed(false);
      if (imageRef.current) imageRef.current.style.transform = '';
    };
    window.addEventListener('resize', reset);
    return () => window.removeEventListener('resize', reset);
  }, []);

  const begin = (event: TouchEvent<HTMLDivElement>, continuation = false): void => {
    const a = event.touches[0], b = event.touches[1];
    if (!a || !imageRef.current) return;
    const pinch = !!b;
    const point = localPoint(b ? (a.clientX + b.clientX) / 2 : a.clientX, b ? (a.clientY + b.clientY) / 2 : a.clientY);
    gesture.current = { start: { ...transform.current }, point, pinch,
      distance: b ? Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)) : 1,
      tap: !pinch && !continuation };
    swipe.current = 0;
    if (pinch) lastTap.current = null;
  };

  const onTouchStart = (event: TouchEvent<HTMLDivElement>): void => {
    if ((event.target as Element).closest('button')) return;
    begin(event);
  };

  const onTouchMove = (event: TouchEvent<HTMLDivElement>): void => {
    const active = gesture.current, a = event.touches[0], b = event.touches[1];
    if (!active || !a) return;
    const point = localPoint(b ? (a.clientX + b.clientX) / 2 : a.clientX, b ? (a.clientY + b.clientY) / 2 : a.clientY);
    const dx = point.x - active.point.x, dy = point.y - active.point.y;
    if (Math.hypot(dx, dy) > 8 || b) active.tap = false;
    if (b && active.pinch) {
      const distance = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      apply(zoomImageFrom(active.start, active.point, point, active.start.scale * distance / active.distance));
    } else if (active.start.scale > 1) {
      apply({ ...active.start, x: active.start.x + dx, y: active.start.y + dy });
    } else if (!active.pinch) {
      swipe.current = Math.max(0, dy);
      imageRef.current!.style.transform = `translateY(${Math.min(160, swipe.current)}px)`;
    }
  };

  const onTouchEnd = (event: TouchEvent<HTMLDivElement>): void => {
    const active = gesture.current;
    if (!active) return;
    if (event.touches.length) { begin(event, true); return; }
    gesture.current = null;
    if (event.type === 'touchcancel') { swipe.current = 0; apply(transform.current); return; }
    if (!active.pinch && active.start.scale === 1 && swipe.current > 90) { onClose(); return; }
    apply(transform.current);
    if (active.tap) {
      const previous = lastTap.current;
      if (previous && Date.now() - previous.at < 300 &&
          Math.hypot(previous.point.x - active.point.x, previous.point.y - active.point.y) < 30) toggleZoom(active.point);
      else lastTap.current = { at: Date.now(), point: active.point };
    } else lastTap.current = null;
  };

  const onDoubleClick = (event: MouseEvent<HTMLImageElement>): void => {
    // A touch double tap is handled above; browsers may also emit dblclick for it.
    const capabilities = (event.nativeEvent as globalThis.MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } }).sourceCapabilities;
    if (capabilities?.firesTouchEvents) return;
    toggleZoom(localPoint(event.clientX, event.clientY));
  };

  const onWheel = (event: WheelEvent<HTMLDivElement>): void => {
    if ((event.target as Element).closest('button') || !imageRef.current) return;
    const point = localPoint(event.clientX, event.clientY);
    apply(zoomImageFrom(transform.current, point, point, transform.current.scale * Math.exp(-event.deltaY * 0.002)));
  };

  return (
    <div
      ref={viewerRef}
      className="hw-imageviewer"
      data-hw-region="imageviewer"
      data-hw-block
      onTouchStart={onTouchStart}
      onTouchMove={onTouchMove}
      onTouchEnd={onTouchEnd}
      onTouchCancel={onTouchEnd}
      onWheel={onWheel}
      role="dialog"
      aria-label="Фото из чата"
    >
      <button
        type="button"
        className="hw-imageviewer-close"
        onClick={onClose}
        aria-label="Закрыть фото"
      >
        <Icon name="close" size={20} />
      </button>
      <img ref={imageRef} src={url} alt="Фото из чата" draggable={false} onDoubleClick={onDoubleClick} />
      <span className="hw-imageviewer-hint">{zoomed ? 'Перемещайте фото · Двойной тап — уменьшить' : 'Два пальца или двойной тап — увеличить · Свайп вниз — закрыть'}</span>
    </div>
  );
}
