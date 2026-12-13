import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BLANK_URL, TEST_PAGE_URL } from '../../native/siteBridge';
import { TopBar } from './TopBar';
import { isSiteStandby, sitePageLabel } from './sitePresentation';
import { EMPTY_STATUS, type SiteStatus } from './types';
import { applySiteEvent } from './applySiteEvent';

const noop = () => undefined;
const render = (status: Partial<SiteStatus> = {}, addressLocked = false, queueCount = 0) =>
  renderToStaticMarkup(
    <TopBar
      compact
      status={{ ...EMPTY_STATUS, ...status }}
      addressLocked={addressLocked}
      queueCount={queueCount}
      zonesOpen={false}
      onOpen={noop}
      onTestPage={noop}
      onYoutube={noop}
      onNav={noop}
      onToggleZones={noop}
      onSearch={noop}
      onQueue={noop}
    />,
  );

const pageUrl = 'https://www.example.com/library/video-one?token=private#episode';

describe('панель сайта в комнате', () => {
  it('ошибка страницы останавливает ожидание и сохраняется до повторной загрузки', () => {
    const failed = applySiteEvent({ ...EMPTY_STATUS, url: pageUrl, loading: true }, {
      t: 'error', pageLoad: true, message: 'net::ERR_CONNECTION_RESET', errorCode: -6, url: pageUrl.split('?')[0],
    });
    expect(failed.loading).toBe(false);
    expect(failed.loadError?.code).toBe(-6);
    expect(applySiteEvent(failed, { t: 'nav', loading: false }).loadError).toEqual(failed.loadError);
    expect(applySiteEvent(failed, { t: 'nav', loading: true }).loadError).toBeNull();
    expect(applySiteEvent(failed, { t: 'error', pageLoad: true, browseId: 'other' })).toBe(failed);
  });

  it('гость может развернуть полную ошибку загрузки и повторить открытие', () => {
    const html = render({ url: pageUrl, title: 'Не удалось открыть веб-страницу',
      loadError: { message: 'Страница не загрузилась: net::ERR_CONNECTION_RESET', url: pageUrl.split('?')[0]!, code: -6 } }, true);
    expect(html).toContain('<summary>Не удалось загрузить сайт</summary>');
    expect(html).toContain('net::ERR_CONNECTION_RESET');
    expect(html).toContain('Код WebView: -6');
    expect(html).toContain('Повторить загрузку');
  });

  it.each(['', BLANK_URL, 'about:blank', 'about:blank#start'])('пустой документ %j не показывает браузерную навигацию', (url) => {
    const status = { ...EMPTY_STATUS, url, title: 'Устаревший заголовок', hookReady: true, loading: true };
    expect(isSiteStandby(status)).toBe(true);
    expect(sitePageLabel(status)).toBe('');
    const html = render(status);
    expect(html).toContain('is-compact is-standby');
    expect(html).toContain('data-hw-region="topbar"');
    expect(html).toContain('Найти видео');
    expect(html.match(/<button\b/g)).toHaveLength(1);
    expect(html).not.toMatch(/Перезагрузить|по истории сайта|Очередь|Устаревший заголовок|hw-dot|file:/);
  });

  it('показывает гостю ожидание, не отнимая доступ к очереди и имеющейся истории', () => {
    const html = render({ url: BLANK_URL, canGoForward: true }, true, 2);
    expect(html).toContain('role="status"');
    expect(html).toContain('Ждём видео от хоста');
    expect(html).toContain('aria-label="Вперёд по истории сайта"');
    expect(html).toContain('aria-label="Очередь видео"');
    expect(html).toContain('class="hw-iconbadge">2');
    expect(html).not.toMatch(/Назад по истории|Перезагрузить|Найти видео|disabled/);
    expect(html.match(/<button\b/g)).toHaveLength(2);
    expect(render({ url: BLANK_URL }, true)).not.toContain('<button');
  });

  it('не сбрасывает сцену на настоящей странице без видео или при наличии живого видео', () => {
    expect(isSiteStandby({ ...EMPTY_STATUS, url: pageUrl })).toBe(false);
    const loadingPage = { ...EMPTY_STATUS, url: pageUrl, loading: true };
    expect(isSiteStandby(loadingPage)).toBe(false);
    expect(isSiteStandby({ ...EMPTY_STATUS, url: TEST_PAGE_URL })).toBe(false);
    expect(isSiteStandby({ ...EMPTY_STATUS, url: 'https://example.com/blank.html' })).toBe(false);
    expect(isSiteStandby({ ...EMPTY_STATUS, url: BLANK_URL, video: { ...EMPTY_STATUS.video, found: true } })).toBe(false);
    expect(isSiteStandby({ ...EMPTY_STATUS, url: BLANK_URL, fullscreen: true })).toBe(false);
  });

  it('во время реальной загрузки показывает хост вместо старого заголовка', () => {
    const html = render({ url: pageUrl, title: 'Другой сайт', loading: true });
    expect(html).toContain('title="example.com" aria-busy="true">example.com');
    expect(html).toContain('hw-dot is-busy');
    expect(html).not.toMatch(/Другой сайт|video-one|token=|is-standby/);
  });

  it('оставляет навигацию, поиск, очередь и полный доступный заголовок на открытой странице', () => {
    const title = 'Полное название очень длинного видео / часть 1';
    const html = render({ url: pageUrl, title, canGoBack: true });
    for (const label of ['Назад по истории сайта', 'Перезагрузить сайт', 'Очередь видео', 'Найти видео']) {
      expect(html).toContain(`aria-label="${label}"`);
    }
    expect(html).toContain(`title="${title}" aria-busy="false">${title}</span>`);
    expect(html).not.toContain('aria-label="Вперёд по истории сайта"');
    expect(html).not.toContain('hw-dot');
  });

  it('показывает обе кнопки истории, когда в обоих направлениях есть страницы', () => {
    const html = render({ url: pageUrl, canGoBack: true, canGoForward: true });
    expect(html).toContain('aria-label="Назад по истории сайта"');
    expect(html).toContain('aria-label="Вперёд по истории сайта"');
    expect(html).not.toContain('disabled');
  });

  it.each(['', pageUrl, '/library/video-one', 'library/video-one', 'video-one', 'video-one?token=private'])('не использует %j как название страницы', (title) => {
    expect(sitePageLabel({ url: pageUrl, title, loading: false })).toBe('example.com');
  });

  it('не показывает имена локальных путей, но оставляет осмысленный заголовок', () => {
    expect(sitePageLabel({ url: TEST_PAGE_URL, title: TEST_PAGE_URL, loading: false })).toBe('Тестовая страница');
    const url = 'file:///private/Мой%20файл.mp4';
    expect(sitePageLabel({ url, title: 'Мой файл.mp4', loading: false })).toBe('Локальная страница');
    expect(sitePageLabel({ url, title: '  Демо\n\tдля пары  ', loading: false })).toBe('Демо для пары');
  });
});
