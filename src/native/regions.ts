import { sendTapRegions } from './siteBridge';
import { siteWindowRect } from '../features/room/videoWindowGeometry';

export interface TapRegion {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface RegionPayload {
  v: 1;
  dpr: number;
  blocking: boolean;
  regions: TapRegion[];
  /** A crop for media artwork; absent when a visible overlay covers the video. */
  preview: (TapRegion & { dpr: number; site: boolean }) | null;
}

const MAX_REGIONS = 32;
const DEBOUNCE_MS = 60;
const HEARTBEAT_MS = 900;

/** PiP: панелей нет, стучаться в Kotlin зонами каждую секунду не нужно. */
let syncPaused = false;

export function setRegionSyncPaused(value: boolean): void {
  syncPaused = value;
}

function isVisible(element: HTMLElement, rect: DOMRect): boolean {
  if (rect.width < 2 || rect.height < 2) {
    return false;
  }
  const style = window.getComputedStyle(element);
  if (style.visibility === 'hidden' || style.display === 'none') {
    return false;
  }
  if (Number.parseFloat(style.opacity || '1') < 0.05) {
    return false;
  }
  // checkVisibility есть в свежих WebView; для старых достаточно проверок выше.
  if (typeof element.checkVisibility === 'function') {
    return element.checkVisibility({ checkOpacity: false, checkVisibilityCSS: true });
  }
  return true;
}

/** Модалки и полноэкранные панели: тап вне их зон не должен уходить сайту. */
function hasBlockingOverlay(): boolean {
  return document.querySelector('[data-hw-block]') !== null;
}

/** Прямоугольники интерактивных слоёв React в CSS-пикселях. */
export function collectTapRegions(): TapRegion[] {
  const nodes = Array.from(
    document.querySelectorAll<HTMLElement>('[data-hw-region]'),
  );
  const regions: TapRegion[] = [];
  for (const element of nodes) {
    const rect = element.getBoundingClientRect();
    if (!isVisible(element, rect)) {
      continue;
    }
    regions.push({
      id: element.dataset.hwRegion ?? 'region',
      x: Math.round(rect.left * 100) / 100,
      y: Math.round(rect.top * 100) / 100,
      w: Math.round(rect.width * 100) / 100,
      h: Math.round(rect.height * 100) / 100,
    });
  }
  // Большие области важнее мелких: при лимите отбрасываем хвост.
  regions.sort((a, b) => b.w * b.h - a.w * a.h);
  return regions.slice(0, MAX_REGIONS);
}

export function collectVideoPreview(): RegionPayload['preview'] {
  const video = document.querySelector<HTMLElement>('.hw-app--room .hw-mid video.hw-video');
  const element = video ?? document.querySelector<HTMLElement>('.hw-app--room .hw-videowindow.is-found');
  if (!element) return null;
  const rect = element.getBoundingClientRect();
  if (!isVisible(element, rect) || ![rect.left, rect.top, rect.width, rect.height].every(Number.isFinite)) return null;
  if (video && ((video as HTMLVideoElement).readyState < 2 || (video as HTMLVideoElement).videoWidth <= 0)) return null;
  for (const blocker of document.querySelectorAll<HTMLElement>('[data-hw-block], .hw-fullscreen-chat__card')) {
    const bounds = blocker.getBoundingClientRect();
    // RoomBackdrop rounds its four surrounding tiles; subpixel edge contact is harmless.
    const overlapWidth = Math.min(bounds.right, rect.right) - Math.max(bounds.left, rect.left);
    const overlapHeight = Math.min(bounds.bottom, rect.bottom) - Math.max(bounds.top, rect.top);
    if (isVisible(blocker, bounds) && overlapWidth > 1 && overlapHeight > 1) return null;
  }
  return {
    id: 'video-preview',
    site: !video,
    ...siteWindowRect({ x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      window.devicePixelRatio, window.visualViewport),
  };
}

export function snapshotRegions(blocking: boolean): RegionPayload {
  return {
    v: 1,
    // CSS px → физические px в Kotlin делаем именно этим коэффициентом.
    dpr: window.devicePixelRatio || 1,
    blocking: blocking || hasBlockingOverlay(),
    regions: collectTapRegions(),
    preview: collectVideoPreview(),
  };
}

/**
 * Следит за раскладкой оверлея и отправляет зоны в Kotlin:
 * ResizeObserver + MutationObserver (панели появляются/исчезают) + ориентация
 * + клавиатура + transitionend, дебаунс 60 мс, плюс heartbeat — страховка.
 */
export function startRegionSync(
  getBlocking: () => boolean,
  onPayload?: (payload: RegionPayload) => void,
): () => void {
  let stopped = false;
  let timer: number | null = null;
  let lastSentAt = 0;

  const send = (): void => {
    if (stopped) {
      return;
    }
    timer = null;
    if (syncPaused) {
      return;
    }
    const payload = snapshotRegions(getBlocking());
    lastSentAt = performance.now();
    onPayload?.(payload);
    void sendTapRegions(payload);
  };

  const schedule = (): void => {
    if (stopped || timer !== null || syncPaused) {
      return;
    }
    const wait = Math.max(DEBOUNCE_MS - (performance.now() - lastSentAt), 0);
    timer = window.setTimeout(send, wait);
  };

  const resizeObserver =
    typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => schedule());

  const observeRegions = (): void => {
    resizeObserver?.disconnect();
    resizeObserver?.observe(document.documentElement);
    if (document.body) {
      resizeObserver?.observe(document.body);
    }
    document.querySelectorAll<HTMLElement>('[data-hw-region]').forEach((element) => {
      resizeObserver?.observe(element);
    });
  };

  observeRegions();

  // Новые панели (модалка, очередь, реакции, видео-окно) не попадают в
  // ResizeObserver, пока их нет в DOM: без MutationObserver их тап-зоны
  // приходят только со следующим heartbeat — и первый тап уходил сайту.
  const mutationObserver =
    typeof MutationObserver === 'undefined' || !document.body
      ? null
      : new MutationObserver(() => {
          observeRegions();
          schedule();
        });
  mutationObserver?.observe(document.body ?? document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['class', 'style', 'hidden'],
  });

  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  window.addEventListener('scroll', schedule, true);
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
  document.addEventListener('focusin', schedule, true);
  document.addEventListener('focusout', schedule, true);
  document.addEventListener('transitionend', schedule, true);
  void document.fonts?.ready.then(schedule);

  const heartbeat = window.setInterval(() => {
    if (!syncPaused) {
      send();
    }
  }, HEARTBEAT_MS);
  schedule();

  return () => {
    stopped = true;
    if (timer !== null) {
      window.clearTimeout(timer);
    }
    window.clearInterval(heartbeat);
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    window.removeEventListener('resize', schedule);
    window.removeEventListener('orientationchange', schedule);
    window.removeEventListener('scroll', schedule, true);
    window.visualViewport?.removeEventListener('resize', schedule);
    window.visualViewport?.removeEventListener('scroll', schedule);
    document.removeEventListener('focusin', schedule, true);
    document.removeEventListener('focusout', schedule, true);
    document.removeEventListener('transitionend', schedule, true);
  };
}
