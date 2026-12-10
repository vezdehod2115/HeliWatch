import { QUEUE_MAX, normalizeQueueItem, type QueueItem, type SitePlayer } from '../../net/protocol';

/** Сравниваем страницы, не подменяя ими исходную ссылку на ролик. */
function queueUrlKey(url: string): string {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return parsed.href;
    // Мобильный YouTube перенаправляет youtu.be и www на m.youtube.com.
    const host = parsed.hostname;
    let videoId = '';
    if (host === 'youtu.be') {
      videoId = /^\/([\w-]+)\/?$/.exec(parsed.pathname)?.[1] ?? '';
    } else if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com') {
      videoId = /^\/watch\/?$/.test(parsed.pathname)
        ? parsed.searchParams.get('v') ?? ''
        : /^\/(?:shorts|live|embed)\/([\w-]+)\/?$/.exec(parsed.pathname)?.[1] ?? '';
    }
    return /^[\w-]+$/.test(videoId) ? `youtube:${videoId}` : parsed.href;
  } catch {
    return url;
  }
}

export function sameSiteQueueUrl(left: string, right: string): boolean {
  return left === right || queueUrlKey(left) === queueUrlKey(right);
}

export function siteQueueIndex(items: readonly QueueItem[], currentUrl: string, player?: SitePlayer | null): number {
  const key = queueUrlKey(currentUrl);
  return items.findIndex((item) => queueUrlKey(item.url) === key &&
    (player === undefined || JSON.stringify(item.player ?? []) === JSON.stringify(player ?? [])));
}

/** Если текущее видео вне очереди, начинаем с первого, а не со второго. */
export function nextSiteQueueIndex(items: readonly QueueItem[], currentUrl: string, player?: SitePlayer | null): number {
  const next = siteQueueIndex(items, currentUrl, player) + 1;
  return next < items.length ? next : -1;
}

export function appendSiteQueueItem(items: QueueItem[], rawItem: QueueItem):
  | { status: 'added'; items: QueueItem[] }
  | { status: 'invalid' | 'duplicate' | 'full' } {
  const item = normalizeQueueItem(rawItem);
  if (!item) return { status: 'invalid' };
  if (siteQueueIndex(items, item.url, item.player ?? null) >= 0) return { status: 'duplicate' };
  if (items.length >= QUEUE_MAX) return { status: 'full' };
  return { status: 'added', items: [...items, item] };
}

export interface BrowseQueueIntent {
  href: string;
  action: 'watch' | 'queue';
  expiresAt: number;
}

/** Принимаем только ответ на явный запрос для той же страницы, не autoplay/предпросмотр. */
export function confirmedBrowseItem(
  intent: BrowseQueueIntent | null,
  data: Record<string, unknown>,
  title: string,
  now: number,
): QueueItem | null {
  if (
    !intent || now > intent.expiresAt ||
    data.event !== 'selected' || data.found !== true || data.href !== intent.href ||
    !/^https?:\/\//i.test(intent.href)
  ) return null;
  return normalizeQueueItem({ url: intent.href, title, player: data.player });
}
