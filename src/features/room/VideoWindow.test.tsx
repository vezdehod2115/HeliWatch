import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VideoWindow } from './VideoWindow';

const noop = () => undefined;
const render = (isHost: boolean, sourceSelected: boolean, loadFailed = false, canResume = false) => renderToStaticMarkup(
  <VideoWindow found={false} sourceSelected={sourceSelected} loadFailed={loadFailed} canResume={canResume} playing={false} time={0}
    duration={0} rate={1} title="Айда!" isHost={isHost} viewOnly={false}
    controlsOpen={false} browserAvailable={isHost} onRect={noop} onTap={noop}
    onToggleControls={noop} onTogglePlay={noop} onSearch={noop}
    playbackActions={{ onSeekTo: noop, onSeekBy: noop, onRate: noop, onInteract: noop }} />,
);

describe('room video startup', () => {
  it.each([true, false])('оставляет запуск без перемотки до возврата размеров кадра (host: %s)', isHost => {
    const html = render(isHost, true, false, true);
    expect(html).toContain('Продолжить');
    expect(html).not.toMatch(/Загружаем|hw-playback|Найти видео/);
    expect(render(isHost, true, true, true)).not.toContain('Продолжить');
    expect(render(isHost, false, false, true)).not.toContain('Продолжить');
  });

  it('не сообщает об открытии страницы после ошибки WebView', () => {
    const html = render(false, true, true);
    expect(html).toContain('Страница не загрузилась');
    expect(html).not.toMatch(/is-loading|Страница открыта|Загружаем видео/);
  });

  it.each([true, false])('shows loading for a selected source before a decoded frame (host: %s)', (isHost) => {
    const html = render(isHost, true);
    expect(html).toContain('hw-videowindow is-loading');
    expect(html).toContain('role="status"');
    expect(html).toContain('Загружаем видео…');
    expect(html).not.toMatch(/Найдите видео|Ждём видео от хоста|Найти видео/);
  });

  it('prompts for selection only while the room has no source', () => {
    expect(render(true, false)).toContain('Найдите видео');
    expect(render(false, false)).toContain('Ждём видео от хоста');
    expect(render(true, false)).not.toContain('is-loading');
  });
});
