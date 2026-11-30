import { describe, expect, it } from 'vitest';
import { applySiteEvent } from '../site/applySiteEvent';
import { EMPTY_STATUS, type SiteEvent } from '../site/types';
import { appendSiteQueueItem } from './siteQueue';
import { SiteBrowseSession } from './siteBrowseSession';

const currentVideo = 'https://m.youtube.com/watch?v=playing';
const nextVideo = 'https://m.youtube.com/watch?v=next';
const preview = (event: string, data: unknown, browseId = 'search-2'): SiteEvent => ({
  t: 'page', event, data, browseId,
});
const ready = preview('hook-ready', { href: nextVideo, title: 'Следующее видео' });
const candidate = preview('selection', { href: nextVideo, selectable: true });
const selected = preview('video', { event: 'selected', href: nextVideo, found: true });

function atCandidate() {
  const search = new SiteBrowseSession('search-2');
  search.receive(ready, 0);
  search.receive(candidate, 0);
  return search;
}

describe('изолированный поиск для очереди', () => {
  it('навигация, паузы и подтверждение предпросмотра не заменяют снимок играющего ролика', () => {
    const playing = {
      ...EMPTY_STATUS,
      url: currentVideo,
      title: 'Играет в комнате',
      video: { ...EMPTY_STATUS.video, found: true, playing: true, time: 16 },
    };
    const search = new SiteBrowseSession('search-2');
    const nav = { t: 'nav', url: nextVideo, title: 'Предпросмотр', loading: true, browseId: search.id };
    for (const event of [nav, ready, candidate, preview('video', { playing: false })]) {
      expect(applySiteEvent(playing, event)).toBe(playing);
      expect(search.receive(event, 0)).toBeNull();
    }
    expect(search.request('queue', 1)).toBe(nextVideo);
    const result = search.receive(selected, 2);
    expect(result).toEqual({ action: 'queue', item: { url: nextVideo, title: 'Следующее видео' } });
    expect(appendSiteQueueItem([], result!.item)).toMatchObject({ status: 'added' });
    expect(applySiteEvent(playing, selected)).toBe(playing);
    // Плеер продолжает слать отметки вперёд, пока идёт поиск.
    expect(applySiteEvent(playing, { t: 'page', event: 'video', data: { time: 22 } }).video)
      .toMatchObject({ time: 22, playing: true });
  });

  it('не принимает сообщения закрытого поиска и не путает очередь с немедленным просмотром', () => {
    const search = atCandidate();
    expect(search.receive(selected, 1)).toBeNull();
    expect(search.request('watch', 2)).toBe(nextVideo);
    expect(search.request('queue', 3)).toBeNull();
    expect(search.receive({ ...selected, browseId: 'closed-search' }, 4)).toBeNull();
    expect(search.receive({ ...selected, browseId: undefined }, 4)).toBeNull();
    expect(search.receive(selected, 5)).toMatchObject({ action: 'watch', item: { url: nextVideo } });
    expect(search.receive(selected, 6)).toBeNull();
  });

  it('не принимает подтверждение после навигации или истечения ожидания', () => {
    const search = atCandidate();
    expect(search.request('queue', 2)).toBe(nextVideo);
    expect(search.receive(selected, 2003)).toBeNull();
    expect(search.request('queue', 2004)).toBe(nextVideo);
    search.receive({ t: 'nav', url: 'https://m.youtube.com/', loading: true, browseId: search.id }, 2005);
    expect(search.candidateHref).toBeNull();
    expect(search.receive(selected, 2006)).toBeNull();
  });
});
