import { afterEach, expect, it, vi } from 'vitest';
import { prepareImage } from './imagePrep';
import { RELAY_IMAGE_MAX_BYTES } from '../../net/relayImages';

afterEach(() => vi.unstubAllGlobals());

it('подбирает размер из результата кодирования вместо шести последовательных пережатий', async () => {
  const close = vi.fn();
  vi.stubGlobal('createImageBitmap', async () => ({ width: 4032, height: 3024, close }));
  const dimensions: number[] = [];
  const canvas = { width: 0, height: 0, getContext: () => ({ drawImage: vi.fn() }),
    toBlob: (done: (blob: Blob) => void) => {
      dimensions.push(canvas.width);
      done(new Blob([new Uint8Array(Math.round(160_000 * (canvas.width / 896) ** 2))]));
    } };
  vi.stubGlobal('document', { createElement: () => canvas });
  const prepared = await prepareImage(new File(['image'], 'photo.jpg', { type: 'image/jpeg' }), RELAY_IMAGE_MAX_BYTES);
  expect(prepared.bytes.length).toBeLessThanOrEqual(RELAY_IMAGE_MAX_BYTES);
  expect(dimensions).toHaveLength(2);
  expect(dimensions[0]).toBe(896);
  expect(prepared.w).toBeGreaterThan(400);
  expect(close).toHaveBeenCalledOnce();
  URL.revokeObjectURL(prepared.previewUrl);
});
