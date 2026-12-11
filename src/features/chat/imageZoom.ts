export interface ImageTransform { scale: number; x: number; y: number }
export interface ImagePoint { x: number; y: number }
export const IMAGE_MAX_ZOOM = 4;
export const INITIAL_IMAGE_TRANSFORM: ImageTransform = { scale: 1, x: 0, y: 0 };

/** Keep a zoomed image in reach; an axis smaller than the viewport stays centred. */
export function clampImageTransform(
  value: ImageTransform,
  image: { width: number; height: number },
  viewport: { width: number; height: number },
): ImageTransform {
  const scale = Math.max(1, Math.min(IMAGE_MAX_ZOOM, value.scale));
  const limitX = Math.max(0, (image.width * scale - viewport.width) / 2);
  const limitY = Math.max(0, (image.height * scale - viewport.height) / 2);
  return { scale, x: Math.max(-limitX, Math.min(limitX, value.x)), y: Math.max(-limitY, Math.min(limitY, value.y)) };
}

/** Zoom around the fingers, including movement of their midpoint. */
export function zoomImageFrom(
  start: ImageTransform, anchor: ImagePoint, midpoint: ImagePoint, requestedScale: number,
): ImageTransform {
  const scale = Math.max(1, Math.min(IMAGE_MAX_ZOOM, requestedScale));
  const ratio = scale / start.scale;
  return { scale, x: midpoint.x - (anchor.x - start.x) * ratio, y: midpoint.y - (anchor.y - start.y) * ratio };
}
