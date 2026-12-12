import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { VideoWindow } from './VideoWindow';

const noop = () => undefined;
const render = (isHost: boolean, sourceSelected: boolean) => renderToStaticMarkup(
  <VideoWindow found={false} sourceSelected={sourceSelected} playing={false} time={0}
    duration={0} rate={1} title="Айда!" isHost={isHost} viewOnly={!isHost}
    controlsOpen={false} browserAvailable={isHost} onRect={noop} onTap={noop}
    onToggleControls={noop} onTogglePlay={noop} onSearch={noop}
    playbackActions={{ onSeekTo: noop, onSeekBy: noop, onRate: noop, onInteract: noop }} />,
);

describe('room video startup', () => {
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
