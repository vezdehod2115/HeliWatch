import type { QueueItem } from '../../net/protocol';
import type { SiteEvent } from '../site/types';
import { confirmedBrowseItem, type BrowseQueueIntent } from './siteQueue';

export interface BrowseSelection {
  action: BrowseQueueIntent['action'];
  item: QueueItem;
}

/** Поиск имеет отдельный адрес, заголовок и намерение; состояние плеера сюда не попадает. */
export class SiteBrowseSession {
  candidateHref: string | null = null;
  private href = '';
  private title = '';
  private intent: BrowseQueueIntent | null = null;

  constructor(readonly id: string) {}

  clearCandidate(): void {
    this.candidateHref = null;
    this.intent = null;
  }

  request(action: BrowseQueueIntent['action'], now: number): string | null {
    const href = this.candidateHref;
    if (!href || (this.intent && now <= this.intent.expiresAt)) return null;
    this.intent = { href, action, expiresAt: now + 2000 };
    return href;
  }

  receive(event: SiteEvent, now: number): BrowseSelection | null {
    if (event.browseId !== this.id) return null;
    if (event.t === 'nav' && typeof event.url === 'string') {
      if (event.loading === true || event.url !== this.href) this.clearCandidate();
      this.href = event.url;
      this.title = typeof event.title === 'string' ? event.title : '';
      return null;
    }
    if (event.t !== 'page' || !event.data || typeof event.data !== 'object') return null;
    const data = event.data as Record<string, unknown>;
    if (event.event === 'hook-ready' && typeof data.href === 'string') {
      if (data.href !== this.href) this.clearCandidate();
      this.href = data.href;
      if (typeof data.title === 'string') this.title = data.title;
    } else if (event.event === 'selection') {
      if (data.href !== this.href) return null;
      this.candidateHref = data.selectable === true && /^https?:\/\//i.test(this.href) ? this.href : null;
      if (this.candidateHref === null) this.intent = null;
    } else if (event.event === 'video' && this.intent) {
      const item = confirmedBrowseItem(this.intent, data, this.title, now);
      if (item) {
        const { action } = this.intent;
        this.intent = null;
        return { action, item };
      }
    }
    return null;
  }
}
