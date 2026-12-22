import { projectState, sampleFromState, type PlaybackAction, type PlaybackState } from '../../net/protocol';
import type { SiteStatus } from '../site/types';
import { sameSiteQueueUrl } from './siteQueue';
import { BLANK_URL } from '../../native/siteBridge';

/** A desktop host's startup page exists only in its own WebView. */
export function guestSiteUrl(url: string): string {
  const page = url.split(/[?#]/, 1)[0];
  return page === 'http://hw-site.localhost/blank.html' || page === BLANK_URL ? BLANK_URL : url;
}

/** A reloaded player may need play() before Android exposes its metadata/dimensions. */
export function canStartSitePlayback(
  targetUrl: string,
  page: Pick<SiteStatus, 'url' | 'loading' | 'video'>,
): boolean {
  return !!targetUrl && !page.loading && sameSiteQueueUrl(page.url, targetUrl) &&
    (page.video.found || (page.video.count > 0 && (!!page.video.src || page.video.startable === true)));
}

/** Во время загрузки метаданных currentTime может временно стать нулём. */
export function pendingSiteSample(
  page: Pick<SiteStatus, 'url' | 'loading' | 'video'>,
  state: PlaybackState,
  receivedAt: number,
  now: number,
) {
  if (state.src.mode !== 'site' || page.video.found || !canStartSitePlayback(state.src.url ?? '', page)) {
    return null;
  }
  return sampleFromState(state, receivedAt, now);
}

export function siteVideoBusy(data: Record<string, unknown>): boolean {
  return data.found !== true || data.buffering === true || data.seeking === true ||
    data.event === 'waiting' || data.event === 'seeking';
}

/** `null`: документ ещё не готов. Пустой массив: ролик уже синхронизирован. */
export function planSiteAlignment(
  targetUrl: string,
  page: Pick<SiteStatus, 'url' | 'loading' | 'video'>,
  state: PlaybackState,
  receivedAt: number,
  now: number,
): PlaybackAction[] | null {
  if (!targetUrl || page.loading || !page.video.found || state.src.mode !== 'site' ||
      !sameSiteQueueUrl(page.url, targetUrl) || !sameSiteQueueUrl(state.src.url ?? '', targetUrl)) {
    return null;
  }
  const actions: PlaybackAction[] = [];
  const { video } = page;
  const time = projectState(state, receivedAt, now);
  if (Math.abs(time - video.time) > 0.2) actions.push({ kind: 'seek', t: time });
  if (Math.abs(state.rate - video.rate) > 0.01) actions.push({ kind: 'rate', rate: state.rate });
  if (state.playing !== video.playing) actions.push({ kind: state.playing ? 'play' : 'pause' });
  return actions;
}
