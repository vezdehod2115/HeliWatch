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
const BATCH_MS = 60;
const HEARTBEAT_MS = 900;
const REGION_SELECTOR = '[data-hw-region]';
const BLOCK_SELECTOR = '[data-hw-block]';
const PREVIEW_BLOCKER_SELECTOR = `${BLOCK_SELECTOR}, .hw-fullscreen-chat__card`;
const TAP_LAYER_SELECTOR = `${REGION_SELECTOR}, ${PREVIEW_BLOCKER_SELECTOR}`;

/** PiP: панелей нет, стучаться в Kotlin зонами каждую секунду не нужно. */
let syncPaused = false;
const pauseListeners = new Set<() => void>();

export function setRegionSyncPaused(value: boolean): void {
  if (syncPaused !== value) {
    syncPaused = value;
    pauseListeners.forEach((listener) => listener());
  }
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
  return document.querySelector(BLOCK_SELECTOR) !== null;
}

/** Прямоугольники интерактивных слоёв React в CSS-пикселях. */
export function collectTapRegions(): TapRegion[] {
  return readTapRegions(document.querySelectorAll<HTMLElement>(REGION_SELECTOR));
}

function readTapRegions(nodes: Iterable<HTMLElement>): TapRegion[] {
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
  for (const blocker of document.querySelectorAll<HTMLElement>(PREVIEW_BLOCKER_SELECTOR)) {
    const bounds = blocker.getBoundingClientRect();
    // RoomBackdrop rounds its four surrounding tiles; subpixel edge contact is harmless.
    const overlapWidth = Math.min(bounds.right, rect.right) - Math.max(bounds.left, rect.left);
    const overlapHeight = Math.min(bounds.bottom, rect.bottom) - Math.max(bounds.top, rect.top);
    if (overlapWidth > 1 && overlapHeight > 1 && isVisible(blocker, bounds)) return null;
  }
  return {
    id: 'video-preview',
    site: !video,
    ...siteWindowRect({ x: rect.left, y: rect.top, w: rect.width, h: rect.height },
      window.devicePixelRatio, window.visualViewport),
  };
}

export function snapshotRegions(blocking: boolean): RegionPayload {
  return readSnapshot(blocking, document.querySelectorAll<HTMLElement>(REGION_SELECTOR));
}

function readSnapshot(blocking: boolean, nodes: Iterable<HTMLElement>): RegionPayload {
  return {
    v: 1,
    // CSS px → физические px в Kotlin делаем именно этим коэффициентом.
    dpr: window.devicePixelRatio || 1,
    blocking: blocking || hasBlockingOverlay(),
    regions: readTapRegions(nodes),
    preview: collectVideoPreview(),
  };
}

/**
 * Объединяет обновления раскладки и отправляет зоны в Kotlin.
 * Первый снимок, появление интерактивных слоёв и возврат из фона обновляются сразу.
 */
export function startRegionSync(
  getBlocking: () => boolean,
  onPayload?: (payload: RegionPayload) => void,
): () => void {
  let active = false;
  let updateTimer: number | null = null;
  let updateUrgent = false;
  let heartbeat: number | null = null;
  let lastPayload: string | null = null;
  let regionsDirty = true;
  let regionNodes: Iterable<HTMLElement> = [];
  let observed = new Set<Element>();

  const resizeObserver =
    typeof ResizeObserver === 'undefined'
      ? null
      : new ResizeObserver(() => schedule());

  const refreshRegionNodes = (): void => {
    regionsDirty = false;
    regionNodes = document.querySelectorAll<HTMLElement>(REGION_SELECTOR);
    if (!resizeObserver) return;

    const targets = new Set<Element>([document.documentElement, ...regionNodes]);
    if (document.body) targets.add(document.body);
    for (const element of observed) {
      if (!targets.has(element)) resizeObserver.unobserve(element);
    }
    for (const element of targets) {
      if (!observed.has(element)) resizeObserver.observe(element);
    }
    observed = targets;
  };

  const flush = (force: boolean): void => {
    if (updateTimer !== null) window.clearTimeout(updateTimer);
    updateTimer = null;
    if (!active || document.hidden) return;

    if (force || regionsDirty || !mutationObserver) refreshRegionNodes();
    const payload = readSnapshot(getBlocking(), regionNodes);
    const serialized = JSON.stringify(payload);
    if (!force && serialized === lastPayload) return;

    lastPayload = serialized;
    if (heartbeat !== null) window.clearTimeout(heartbeat);
    heartbeat = window.setTimeout(() => flush(true), HEARTBEAT_MS);
    onPayload?.(payload);
    void sendTapRegions(payload);
  };

  const queueUpdate = (urgent: boolean): void => {
    if (!active) return;
    if (updateTimer !== null) {
      if (!urgent || updateUrgent) return;
      window.clearTimeout(updateTimer);
    }
    updateUrgent = urgent;
    updateTimer = window.setTimeout(() => flush(false), urgent ? 0 : BATCH_MS);
  };
  const schedule = (): void => queueUpdate(false);

  const containsSelector = (node: Node, selector: string): boolean => {
    if (node.nodeType !== Node.ELEMENT_NODE) return false;
    const element = node as Element;
    return element.matches(selector) || element.querySelector(selector) !== null;
  };
  const mutationObserver =
    typeof MutationObserver === 'undefined'
      ? null
      : new MutationObserver((records) => {
          let urgent = false;
          for (const record of records) {
            if (record.type === 'childList') {
              regionsDirty ||= record.target === document.documentElement;
              for (const nodes of [record.addedNodes, record.removedNodes]) {
                for (const node of nodes) {
                  // При перестановке DOM-порядок областей тоже может измениться.
                  regionsDirty ||= containsSelector(node, REGION_SELECTOR);
                  urgent ||= regionsDirty || containsSelector(node, TAP_LAYER_SELECTOR);
                }
              }
            } else if (record.attributeName === 'data-hw-region') {
              regionsDirty = true;
              urgent = true;
            } else if (record.attributeName === 'data-hw-block' || record.attributeName === 'hidden') {
              urgent = true;
            }
          }
          queueUpdate(urgent);
        });

  const layoutEvents: [EventTarget, string, boolean?][] = [
    [window, 'resize'],
    [window, 'orientationchange'],
    [window, 'scroll', true],
    [document, 'focusin', true],
    [document, 'focusout', true],
    [document, 'transitionend', true],
    [document, 'transitioncancel', true],
    [document, 'animationend', true],
    [document, 'load', true],
    [document, 'loadeddata', true],
    [document, 'emptied', true],
    [document, 'resize', true],
  ];
  if (window.visualViewport) {
    layoutEvents.push([window.visualViewport, 'resize'], [window.visualViewport, 'scroll']);
  }

  const suspend = (): void => {
    active = false;
    if (updateTimer !== null) window.clearTimeout(updateTimer);
    if (heartbeat !== null) window.clearTimeout(heartbeat);
    updateTimer = null;
    heartbeat = null;
    resizeObserver?.disconnect();
    mutationObserver?.disconnect();
    observed.clear();
    regionNodes = [];
    for (const [target, event, capture] of layoutEvents) {
      target.removeEventListener(event, schedule, capture);
    }
  };

  const updateActivity = (): void => {
    const shouldRun = !syncPaused && !document.hidden;
    if (shouldRun === active) return;
    if (!shouldRun) {
      suspend();
      return;
    }

    active = true;
    lastPayload = null;
    regionsDirty = true;
    mutationObserver?.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
      attributeFilter: ['class', 'style', 'hidden', 'data-hw-region', 'data-hw-block', 'data-hw-keyboard'],
    });
    for (const [target, event, capture] of layoutEvents) {
      target.addEventListener(event, schedule, capture);
    }
    queueUpdate(true);
  };

  pauseListeners.add(updateActivity);
  document.addEventListener('visibilitychange', updateActivity);
  void document.fonts?.ready.then(schedule);
  updateActivity();

  return () => {
    pauseListeners.delete(updateActivity);
    document.removeEventListener('visibilitychange', updateActivity);
    if (active) suspend();
  };
}
