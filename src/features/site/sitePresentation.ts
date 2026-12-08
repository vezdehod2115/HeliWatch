import { BLANK_URL, TEST_PAGE_URL } from '../../native/siteBridge';
import type { SiteStatus } from './types';

const withoutQueryOrHash = (url: string): string => url.trim().split(/[?#]/, 1)[0] ?? '';

/** Only the startup documents are blank; a real page may not have found a video yet. */
export function isSiteStandby({ url, video, fullscreen }: Pick<SiteStatus, 'url' | 'video' | 'fullscreen'>): boolean {
  const document = withoutQueryOrHash(url);
  // Loading and hook/title updates alone don't identify a new document. Keep the
  // compact row until the WebView reports the destination, but never shrink live video.
  return !video.found && !fullscreen && isBlankDocument(document);
}

function isBlankDocument(document: string): boolean {
  return document === '' || document === BLANK_URL || document.toLowerCase() === 'about:blank';
}

function parseUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

function readableTitle(title: string, url: URL | null): string {
  const text = title.replace(/\s+/g, ' ').trim();
  // WebView may send a URL or filename as its title when no document title exists.
  if (/^(?:[a-z][\w+.-]*:\/\/|(?:file|about|data|blob):|[a-z]:[\\/]|[\\/?#])/i.test(text) ||
    /^[^\s/]+[/?#]\S+$/.test(text)) return '';
  if (url) {
    const pathname = url.pathname.slice(1);
    const filename = pathname.split('/').at(-1);
    if ([pathname, filename].some((part) => {
      if (text === part) return true;
      try {
        return part !== undefined && text === decodeURIComponent(part);
      } catch {
        return false;
      }
    })) return '';
  }
  return text;
}

/** A single complete label for room chrome, with no URL path, query, or private file fallback. */
export function sitePageLabel({ url, title, loading }: Pick<SiteStatus, 'url' | 'title' | 'loading'>): string {
  const document = withoutQueryOrHash(url);
  if (isBlankDocument(document)) return '';
  const parsed = parseUrl(url);
  // On navigation Android may report the previous page's title alongside the next URL.
  const pageTitle = loading ? '' : readableTitle(title, parsed);
  if (pageTitle) return pageTitle;
  if (parsed?.protocol === 'http:' || parsed?.protocol === 'https:') {
    return parsed.hostname.replace(/^www\./, '');
  }
  if (document === TEST_PAGE_URL) return 'Тестовая страница';
  if (parsed?.protocol === 'file:') return 'Локальная страница';
  return loading ? 'Загрузка…' : 'Сайт';
}
