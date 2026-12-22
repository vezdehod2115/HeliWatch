import { describe, expect, it } from 'vitest';
import type { PlaybackState } from '../../net/protocol';
import { EMPTY_STATUS } from '../site/types';
import { BLANK_URL } from '../../native/siteBridge';
import { guestSiteUrl, pendingSiteSample, planSiteAlignment, siteVideoBusy } from './sitePlayback';

const target = 'https://youtu.be/next-video';
const page = {
  url: 'https://m.youtube.com/watch?v=next-video',
  loading: false,
  video: { ...EMPTY_STATUS.video, found: true, time: 3 },
};
const state: PlaybackState = {
  by: 'host', seq: 8, playing: true, t: 20, rate: 1.5,
  src: { mode: 'site', url: target, duration: 120 },
};

describe('Синхронизация после загрузки страницы', () => {
  it('возобновляет VK с сохранённой позиции даже до появления размеров кадра', () => {
    const url = 'https://vkvideo.ru/video-10_20';
    const vk = { url, loading: false, video: { ...EMPTY_STATUS.video, count: 1, src: 'blob:vk', startable: true } };
    const paused = { ...state, playing: false, src: { ...state.src, url } };
    expect(pendingSiteSample(vk, paused, 1000, 10000)).toEqual({
      time: 20, duration: 120, rate: 1.5, playing: false,
    });
    expect(pendingSiteSample(vk, state, 1000, 10000)).toBeNull();
    expect(pendingSiteSample({ ...vk, loading: true }, paused, 1000, 10000)).toBeNull();
    expect(pendingSiteSample({ ...vk, video: EMPTY_STATUS.video }, paused, 1000, 10000)).toBeNull();
    const resumed = { ...paused, playing: true };
    const ready = { ...vk, video: { ...vk.video, found: true, playing: true } };
    expect(planSiteAlignment(url, ready, resumed, 10000, 11000)).toEqual([
      { kind: 'seek', t: 21.5 }, { kind: 'rate', rate: 1.5 },
    ]);
  });

  it('отличает подгрузку и незавершённую перемотку от готового видео', () => {
    const sample = { found: true, playing: true };
    expect(siteVideoBusy({ ...sample, event: 'waiting' })).toBe(true);
    expect(siteVideoBusy({ ...sample, event: 'timeupdate', buffering: true })).toBe(true);
    expect(siteVideoBusy({ ...sample, event: 'remote-seek', seeking: true })).toBe(true);
    expect(siteVideoBusy({ ...sample, event: 'remote-seek', seeking: false })).toBe(false);
    expect(siteVideoBusy({ ...sample, event: 'playing' })).toBe(false);
  });

  it('открывает пустую комнату локально, не меняя адрес сайта и параметры серии', () => {
    expect(guestSiteUrl('http://hw-site.localhost/blank.html#start')).toBe(BLANK_URL);
    expect(guestSiteUrl(BLANK_URL)).toBe(BLANK_URL);
    for (const url of ['https://example.com/blank.html', 'https://aida-lordfilm.lol/season-1-episode-4.html?x=1#v']) {
      expect(guestSiteUrl(url)).toBe(url);
    }
  });

  it('не расходует отложенную синхронизацию на старой или ещё не готовой странице', () => {
    expect(planSiteAlignment(target, { ...page, url: 'https://youtu.be/previous' }, state, 1000, 3000)).toBeNull();
    expect(planSiteAlignment(target, { ...page, loading: true }, state, 1000, 3000)).toBeNull();
    expect(planSiteAlignment(target, { ...page, video: EMPTY_STATUS.video }, state, 1000, 3000)).toBeNull();
    const other = { ...state, src: { ...state.src, url: 'https://youtu.be/previous' } };
    expect(planSiteAlignment(target, page, other, 1000, 3000)).toBeNull();
  });

  it('после редиректа YouTube применяет позицию, скорость и запуск по последнему снимку', () => {
    expect(planSiteAlignment(target, page, state, 1000, 3000)).toEqual([
      { kind: 'seek', t: 23 }, { kind: 'rate', rate: 1.5 }, { kind: 'play' },
    ]);
  });

  it('на паузе не проецирует время вперёд', () => {
    expect(planSiteAlignment(target, page, { ...state, rate: 1, playing: false }, 1000, 3000))
      .toEqual([{ kind: 'seek', t: 20 }]);
  });
});
