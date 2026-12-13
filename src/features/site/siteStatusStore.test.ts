import { expect, it, vi } from 'vitest';
import { applySiteEvent } from './applySiteEvent';
import { createSiteStatusStore } from './siteStatusStore';
import { EMPTY_STATUS, type SiteEvent } from './types';

function video(time: number, playing = true, src = 'video.mp4'): SiteEvent {
  return { t: 'page', event: 'video', data: { found: true, count: 1, duration: 120, playing, time, src } };
}

it('keeps identical video samples referentially stable', () => {
  const playing = applySiteEvent(EMPTY_STATUS, video(10));
  expect(applySiteEvent(playing, video(10))).toBe(playing);
});

it('delivers every raw event and updates only the position for routine playback', () => {
  const site = createSiteStatusStore();
  const metadataChanged = vi.fn();
  const positionChanged = vi.fn();
  const delivered = vi.fn((event: SiteEvent) => ({ event, time: site.getStatus().video.time }));
  site.status.subscribe(metadataChanged);
  site.position.subscribe(positionChanged);

  site.receive(video(10), delivered);
  const metadata = site.status.getState();
  site.receive(video(10.25), delivered);
  site.receive(video(10.25), delivered);
  expect(site.status.getState()).toBe(metadata);
  expect(metadataChanged).toHaveBeenCalledTimes(1);
  expect(positionChanged.mock.calls).toEqual([[10, 0], [10.25, 10]]);
  expect(delivered).toHaveBeenCalledTimes(3);
  expect(delivered.mock.results[2]?.value.time).toBe(10.25);
});

it('captures pause, seek, player replacement and navigation separately', () => {
  const site = createSiteStatusStore();
  const metadataChanged = vi.fn();
  const delivered = vi.fn();
  site.status.subscribe(metadataChanged);
  site.receive(video(10), delivered);
  site.receive(video(10, false), delivered);
  const seek = { t: 'page', event: 'remote-seek', data: { count: 1, time: 60, playing: false } };
  site.receive(seek, delivered);
  expect(site.position.getState()).toBe(60);
  expect(site.getStatus().video.playing).toBe(false);
  expect(delivered).toHaveBeenLastCalledWith(seek);

  site.receive(video(0, false, 'other.mp4'), delivered);
  expect(site.status.getState().video.src).toBe('other.mp4');
  expect(metadataChanged).toHaveBeenCalledTimes(4);
  site.receive({ t: 'nav', loading: true, url: 'https://example.test/' }, delivered);
  expect(site.status.getState().video).toBe(EMPTY_STATUS.video);
  const browsing = { ...video(80), browseId: 'search' };
  site.receive(browsing, delivered);
  expect(delivered).toHaveBeenLastCalledWith(browsing);
  expect(site.position.getState()).toBe(0);
});
