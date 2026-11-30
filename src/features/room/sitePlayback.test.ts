import { describe, expect, it } from 'vitest';
import type { PlaybackState } from '../../net/protocol';
import { EMPTY_STATUS } from '../site/types';
import { planSiteAlignment } from './sitePlayback';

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
