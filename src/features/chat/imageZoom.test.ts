import { describe, expect, it } from 'vitest';
import { clampImageTransform, INITIAL_IMAGE_TRANSFORM, zoomImageFrom } from './imageZoom';

describe('увеличение фото из чата', () => {
  it('сохраняет точку под пальцами при увеличении и перемещении их середины', () => {
    const start = { scale: 2, x: -30, y: 40 };
    const anchor = { x: 50, y: 80 }, midpoint = { x: 70, y: 120 };
    const next = zoomImageFrom(start, anchor, midpoint, 3);
    expect((midpoint.x - next.x) / next.scale).toBe((anchor.x - start.x) / start.scale);
    expect((midpoint.y - next.y) / next.scale).toBe((anchor.y - start.y) / start.scale);
  });

  it('ограничивает масштаб, не даёт увести фото за экран и центрирует короткую ось', () => {
    expect(clampImageTransform({ scale: 10, x: -2000, y: 1000 }, { width: 300, height: 100 },
      { width: 360, height: 700 })).toEqual({ scale: 4, x: -420, y: 0 });
    expect(clampImageTransform({ scale: 0.5, x: 100, y: 100 }, { width: 300, height: 100 },
      { width: 360, height: 700 })).toEqual(INITIAL_IMAGE_TRANSFORM);
    expect(zoomImageFrom(INITIAL_IMAGE_TRANSFORM, { x: 10, y: 0 }, { x: 10, y: 0 }, 20).scale).toBe(4);
  });
});
