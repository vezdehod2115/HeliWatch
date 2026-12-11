import { sha256Hex, type SendImageResult } from './blobs';
import { IMAGE_MIN_BYTES, imageChunkCount, isImageStartPayload, type ImageScope, type ImageStartPayload } from './protocol';
import { decodeBase64, encodeBase64 } from './relayEncoding';

// A full image and its base64/envelope must fit one bounded, fragmented relay message.
export const RELAY_IMAGE_MAX_BYTES = 44 * 1024;
export const RELAY_MEDIA_VERSION = 1;
const MAX_IN_FLIGHT = 8;
const RECEIPT_TIMEOUT = 21_000;
const QUEUE_RETRY_MS = 250;
const ATTEMPTS = 2;

export interface RelayImagePayload extends ImageStartPayload { data: string }

export function isRelayImage(value: unknown): value is RelayImagePayload {
  if (!isImageStartPayload(value) || value.size > RELAY_IMAGE_MAX_BYTES) return false;
  const { data } = value as RelayImagePayload;
  return typeof data === 'string' && data.length === Math.ceil(value.size / 3) * 4;
}

export async function readRelayImage(payload: RelayImagePayload): Promise<Uint8Array | null> {
  const bytes = decodeBase64(payload.data, payload.size);
  return bytes && await sha256Hex(bytes) === payload.sha256 ? bytes : null;
}

type Photo = { bytes: Uint8Array; mime: string; w: number; h: number };

interface Options {
  id: string;
  photo: Photo;
  scope: ImageScope;
  recipients: readonly string[];
  isCurrent: (peerId: string) => boolean;
  send: (peerId: string, payload: RelayImagePayload, isPending: () => boolean) => boolean;
  onProgress?: (sent: number, total: number) => void;
}

interface Pending {
  recipients: Set<string>;
  ack: (peerId: string) => void;
  finish: (error?: string, cancelled?: boolean) => void;
}

/** Wait for an admitted recipient to verify the photo, not just a successful socket write. */
export class RelayImageSender {
  private readonly pending = new Map<string, Pending>();

  send(options: Options): Promise<SendImageResult> {
    const { id, photo, scope } = options;
    const size = photo.bytes.byteLength;
    if (size > RELAY_IMAGE_MAX_BYTES) return Promise.resolve(failed('Фото слишком большое для реле'));
    if (size < IMAGE_MIN_BYTES) return Promise.resolve(failed('Файл слишком мал'));
    if (this.pending.size >= MAX_IN_FLIGHT) return Promise.resolve(failed('Подождите, пока отправятся другие фото'));
    const recipients = new Set(options.recipients);
    const total = recipients.size;
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const job: Pending = {
        recipients,
        ack: (peerId) => {
          if (!recipients.delete(peerId) || this.pending.get(id) !== job) return;
          options.onProgress?.(Math.round(size * (total - recipients.size) / total), size);
          if (!recipients.size) job.finish();
        },
        finish: (error, cancelled = false) => {
          if (this.pending.get(id) !== job) return;
          this.pending.delete(id);
          clearTimeout(timer);
          resolve({ ok: !error && !cancelled, cancelled, chunks: error || cancelled ? 0 : imageChunkCount(size), error });
        },
      };
      this.pending.set(id, job);
      // Copy before hashing so a caller cannot change the bytes between digest and send.
      const bytes = photo.bytes.slice();
      void sha256Hex(bytes).then((sha256) => {
        const payload: RelayImagePayload = {
          id, scope, mime: photo.mime, w: photo.w, h: photo.h,
          size, chunks: imageChunkCount(size), sha256, data: encodeBase64(bytes),
        };
        if (!isRelayImage(payload)) return job.finish('Некорректное фото');
        if (!total) return job.finish();
        const attempts = new Map<string, number>();
        const retryAt = new Map<string, number>();
        const queueDeadline = Date.now() + RECEIPT_TIMEOUT * ATTEMPTS;
        const offer = () => {
          if (this.pending.get(id) !== job) return;
          const now = Date.now();
          let next = Infinity;
          for (const peerId of recipients) {
            if (!options.isCurrent(peerId)) return job.finish('Получатель вышел из комнаты');
            if ((retryAt.get(peerId) ?? 0) <= now) {
              const count = attempts.get(peerId) ?? 0;
              if (count >= ATTEMPTS) return job.finish('Фото не подтверждено получателем');
              const queued = options.send(peerId, payload,
                () => this.pending.get(id) === job && recipients.has(peerId) && options.isCurrent(peerId));
              if (!queued && now >= queueDeadline) return job.finish('Очередь отправки фото занята');
              if (queued) attempts.set(peerId, count + 1);
              // A rejected enqueue has sent nothing. Don't wait for a receipt or
              // re-enqueue photos already accepted for the other recipients.
              retryAt.set(peerId, now + (queued ? RECEIPT_TIMEOUT : QUEUE_RETRY_MS));
            }
            next = Math.min(next, retryAt.get(peerId)!);
          }
          if (this.pending.get(id) === job) timer = setTimeout(offer, Math.max(0, next - now));
        };
        offer();
      }).catch(() => job.finish('Не удалось подготовить фото к отправке'));
    });
  }

  acknowledge(id: string, peerId: string): void { this.pending.get(id)?.ack(peerId); }
  cancel(id: string): void { this.pending.get(id)?.finish(undefined, true); }

  removePeer(peerId: string): void {
    for (const job of this.pending.values()) {
      if (job.recipients.has(peerId)) job.finish('Получатель вышел из комнаты');
    }
  }

  reset(): void {
    for (const job of this.pending.values()) job.finish(undefined, true);
  }
}

function failed(error: string): SendImageResult {
  return { ok: false, cancelled: false, chunks: 0, error };
}
