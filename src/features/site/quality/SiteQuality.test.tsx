import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VideoWindow } from '../../room/VideoWindow';
import { BottomBar } from '../BottomBar';
import { SiteQualityButton, SiteQualityDialog } from './SiteQuality';
import { applyQualityEvent, createQualityDialog } from './qualityState';
import type { SiteQualityController } from './useSiteQuality';

const noop = () => undefined;
const windowProps = {
  found: true, playing: true, time: 2, duration: 20, title: 'Видео',
  controlsOpen: false, queueCount: 0, browserAvailable: false,
  onRect: noop, onTap: noop, onToggleControls: noop, onTogglePlay: noop, onSeekTo: noop,
  onSeekBy: noop, onSearch: noop, onQueue: noop, onAddToQueue: noop, onOpenQuality: noop,
};
const bottomProps = {
  view: { found: true, playing: true, time: 2, duration: 20, rate: 1 },
  label: 'Видео', collapsed: false, canSync: false, onToggleCollapsed: noop, onTogglePlay: noop,
  onSeek: noop, onSeekTo: noop, onRate: noop, onSyncToMe: noop, onOpenQuality: noop,
};
const initial = createQualityDialog(1, 'https://m.youtube.com/watch?v=a');
const ready = {
  sessionId: 1, status: 'ready', provider: 'youtube',
  options: [{ id: 'auto', label: 'Авто' }, { id: 'hd720', label: '720p' }, { id: 'medium', label: '360p' }],
  current: 'medium', selected: null,
};
const message = (data: unknown) => ({ t: 'page', event: 'quality', data });
const dialog = (state: SiteQualityController['state'], open = true) => renderToStaticMarkup(
  <SiteQualityDialog controller={{ enabled: open, open, state, show: noop, dismiss: () => true, retry: noop, select: noop }} />,
);

describe('элементы управления локальным качеством', () => {
  it('показывает кнопку хосту и гостю даже без панели транспорта, в том числе поверх fullscreen', () => {
    const host = renderToStaticMarkup(<VideoWindow {...windowProps} isHost viewOnly={false} />);
    const guest = renderToStaticMarkup(<VideoWindow {...windowProps} isHost={false} viewOnly fullscreen />);
    expect(host).toContain('aria-label="Качество видео"');
    expect(guest).toContain('aria-label="Качество видео"');
    expect(guest).toContain('is-fullscreen');
    expect(guest).not.toContain('hw-videowindow-controls');
    expect(renderToStaticMarkup(<VideoWindow {...windowProps} found={false} isHost viewOnly={false} />))
      .not.toContain('aria-label="Качество видео"');
  });

  it('в нижней панели выбор локален для сайта, даже если транспорт заблокирован', () => {
    expect(renderToStaticMarkup(<BottomBar {...bottomProps} mode="site" viewOnly />)).toContain('aria-haspopup="dialog"');
    for (const mode of ['local', 'stream'] as const) {
      expect(renderToStaticMarkup(<BottomBar {...bottomProps} mode={mode} />)).not.toContain('aria-haspopup="dialog"');
    }
  });

  it('тап по кнопке не сворачивает транспорт окна видео', () => {
    const onOpen = vi.fn();
    const stopPropagation = vi.fn();
    const order: string[] = [];
    stopPropagation.mockImplementation(() => { order.push('stop'); });
    onOpen.mockImplementation(() => { order.push('open'); });
    SiteQualityButton({ onOpen }).props.onClick({ stopPropagation });
    expect(order).toEqual(['stop', 'open']);
  });

  it('показывает доступные варианты, отличает текущий поток от подтверждённого режима и блокирует тапы сайта', () => {
    const state = applyQualityEvent(initial, message({ ...ready, selected: 'auto' }));
    const html = dialog(state);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('data-hw-region="site-quality"');
    expect(html).toContain('data-hw-block="true"');
    expect(html).toContain('Сейчас в плеере: <strong>360p</strong>');
    expect(html).toContain('aria-pressed="true" aria-disabled="false"><span>Авто</span>');
    expect(html).toContain('aria-pressed="false" aria-disabled="false"><span>720p</span>');
    expect(html).toContain('Только на вашем устройстве');
    expect(dialog(state, false)).toBe('');
  });

  it('явно объясняет отсутствие способа изменить качество, не выдавая размеры за варианты', () => {
    const unsupported = { sessionId: 1, status: 'unsupported', options: ready.options, current: 'medium' };
    const youtube = dialog(applyQualityEvent(initial, message({ ...unsupported, provider: 'youtube' })));
    expect(youtube).toContain('HeliWatch не может изменить качество');
    expect(youtube).toContain('в настройках самого YouTube');
    expect(youtube).not.toContain('hw-quality-option');
    const file = dialog(applyQualityEvent(initial, message(unsupported)));
    expect(file).toContain('У файла или потока с одним вариантом');
    expect(file).not.toContain('360p');
  });

  it('не принимает события поиска, старый запрос и неподтверждённый выбор', () => {
    const preview = { ...message(ready), browseId: 'search-123' };
    expect(applyQualityEvent(initial, preview)).toBe(initial);
    expect(applyQualityEvent(initial, message({ ...ready, sessionId: 99 }))).toBe(initial);
    const pending = {
      ...applyQualityEvent(initial, message(ready)),
      pending: { requestId: 2, id: 'hd720', label: '720p' },
    };
    expect(dialog(pending)).toContain('Проверяем «720p»');
    expect(dialog(pending)).toContain('aria-disabled="true"');
    const incoherent = applyQualityEvent(pending, message({ ...ready, result: { requestId: 2, outcome: 'playing' } }));
    expect(incoherent.pending).toBe(pending.pending);
    const unrelated = applyQualityEvent(pending, message({ ...ready, result: { requestId: 9, outcome: 'unconfirmed' } }));
    expect(unrelated.feedback).toBeNull();
    const unconfirmed = applyQualityEvent(pending, message({ ...ready, result: { requestId: 2, outcome: 'unconfirmed' } }));
    expect(unconfirmed.pending).toBeNull();
    expect(dialog(unconfirmed)).toContain('Качество могло не измениться');
    expect(dialog(unconfirmed)).not.toContain('aria-pressed="true"');
  });
});
