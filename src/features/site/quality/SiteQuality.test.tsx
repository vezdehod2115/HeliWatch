import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VideoWindow } from '../../room/VideoWindow';
import { LocalPlayer } from '../../localplay/LocalPlayer';
import { SiteQualityButton, SiteQualityDialog } from './SiteQuality';
import { applyQualityEvent, createQualityDialog } from './qualityState';
import type { SiteQualityController } from './useSiteQuality';

const noop = () => undefined;
const playbackView = { found: true, playing: true, time: 2, duration: 20, rate: 1.25 };
const playbackActions = { onSeekTo: noop, onSeekBy: noop, onRate: noop, onInteract: noop };
const windowProps = {
  ...playbackView, title: 'Тестовый ролик', playbackActions,
  controlsOpen: false, browserAvailable: false,
  onRect: noop, onTap: noop, onToggleControls: noop, onTogglePlay: noop,
  onSearch: noop, onToggleFullscreen: noop,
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
  it.each([
    [1920, 800, '1920 / 800'],
    [720, 1280, '720 / 1280'],
  ])('задаёт окну пропорции кадра любого сайта (%s×%s)', (width, height, ratio) => {
    const html = renderToStaticMarkup(
      <VideoWindow {...windowProps} videoWidth={width} videoHeight={height} isHost viewOnly={false} />,
    );
    expect(html).toContain(`style="aspect-ratio:${ratio}"`);
  });

  it.each([false, true])('качество открывается внутри меню плеера (fullscreen=%s)', (fullscreen) => {
    const state = applyQualityEvent(initial, message({ ...ready, selected: 'auto' }));
    const quality = { enabled: true, open: true, state, show: noop, dismiss: () => true, retry: noop, select: noop };
    const html = renderToStaticMarkup(<VideoWindow {...windowProps} controlsOpen isHost viewOnly={false}
      fullscreen={fullscreen} quality={quality} playbackActions={{ ...playbackActions, settingsOpen: true }} />);
    expect(html).toContain('class="hw-playback-settings" role="dialog"');
    expect(html).toContain('aria-label="Назад к настройкам"');
    expect(html).toContain('Доступное качество видео');
    expect(html).toContain('<span>720p</span>');
    expect(html).not.toContain('hw-modal');
    expect(html).not.toContain('aria-label="Скорость воспроизведения"');
  });

  it('показывает качество и скорость в одном меню плеера', () => {
    const quality = { enabled: true, open: false, state: null, show: noop, dismiss: () => true, retry: noop, select: noop };
    const html = renderToStaticMarkup(<VideoWindow {...windowProps} controlsOpen isHost viewOnly={false}
      quality={quality} playbackActions={{ ...playbackActions, settingsOpen: true }} />);
    expect(html).toContain('aria-label="Качество видео"');
    expect(html).toContain('aria-label="Скорость воспроизведения"');
    expect(html).toContain('<option value="2">2×</option>');
    expect(html).not.toContain('hw-modal');
  });

  it.each([false, true])('оставляет полный экран крайней кнопкой у правого края (fullscreen=%s)', (fullscreen) => {
    const html = renderToStaticMarkup(<VideoWindow {...windowProps} controlsOpen isHost viewOnly={false} fullscreen={fullscreen} />);
    const toolbar = html.split('class="hw-playback-toolbar"')[1] ?? '';
    const labels = [...toolbar.matchAll(/<button\b[^>]*aria-label="([^"]+)"/g)].map((match) => match[1]);
    expect(labels).toEqual(['Настройки воспроизведения', fullscreen ? 'Выйти из полного экрана' : 'На весь экран']);
  });

  it.each([false, true])('название, настройки и полный экран видны только вместе с панелью (fullscreen=%s)', (fullscreen) => {
    const fullLabel = fullscreen ? 'Выйти из полного экрана' : 'На весь экран';
    for (const isHost of [true, false]) {
      const hidden = renderToStaticMarkup(<VideoWindow {...windowProps} isHost={isHost} viewOnly={false} fullscreen={fullscreen} />);
      const open = renderToStaticMarkup(<VideoWindow {...windowProps} controlsOpen isHost={isHost} viewOnly={false} fullscreen={fullscreen} />);
      for (const marker of ['Тестовый ролик', 'aria-label="Настройки воспроизведения"', `aria-label="${fullLabel}"`, 'hw-videowindow-controls']) {
        expect(hidden).not.toContain(marker);
        expect(open).toContain(marker);
      }
    }
  });

  it('не показывает качество или скорость в пустом окне и у зрителя эфира', () => {
    const empty = renderToStaticMarkup(<VideoWindow {...windowProps} found={false} controlsOpen isHost viewOnly={false} />);
    const viewer = renderToStaticMarkup(<VideoWindow {...windowProps} playing={false} controlsOpen isHost={false} viewOnly />);
    for (const html of [empty, viewer]) {
      expect(html).not.toContain('aria-label="Качество видео"');
      expect(html).not.toContain('aria-label="Скорость воспроизведения"');
      expect(html).not.toContain('aria-label="Играть"');
    }
  });

  it.each([false, true])('показывает текущую скорость в открытом плеере сайта (fullscreen=%s)', (fullscreen) => {
    const html = renderToStaticMarkup(<VideoWindow {...windowProps} controlsOpen isHost viewOnly={false} fullscreen={fullscreen} />);
    expect(html).toContain('aria-label="Настройки воспроизведения"');
    expect(html).toContain('<span>1.25×</span>');
    expect(html).toContain('aria-haspopup="dialog" aria-expanded="false"');
  });

  it.each(['local', 'stream'] as const)('файловый плеер (%s) оставляет настройки скорости и перемотку', (variant) => {
    const html = renderToStaticMarkup(
      <LocalPlayer
        src="blob:video" fileName="Видео.mp4" variant={variant} playbackView={playbackView} playbackActions={playbackActions}
        controlsOpen onToggleControls={noop} onPick={noop} onMetadata={noop} onProgress={noop}
        onUserAction={noop} onNotice={noop}
      />,
    );
    expect(html).toContain('aria-label="Настройки воспроизведения"');
    expect(html).toContain('aria-label="Перемотка видео"');
    expect(html).not.toContain('aria-label="Качество видео"');
  });

  it('оставляет кнопку запуска у видео на паузе, не открывая остальные элементы', () => {
    const html = renderToStaticMarkup(<VideoWindow {...windowProps} playing={false} isHost viewOnly={false} />);
    expect(html).toContain('aria-label="Играть"');
    expect(html).not.toContain('hw-videowindow-top');
    expect(html).not.toContain('hw-videowindow-controls');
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
