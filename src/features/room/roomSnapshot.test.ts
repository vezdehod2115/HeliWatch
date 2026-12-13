import { expect, it } from 'vitest';
import { useRoomStore } from '../../stores/room';
import type { PlaybackState } from '../../net/protocol';
import { roomSnapshot, sameSitePlayer } from './roomSnapshot';

it('ignores clock drift and heartbeat timestamps in room UI state', () => {
  const room = useRoomStore.getInitialState();
  const playback: PlaybackState = {
    src: { mode: 'site', url: 'https://example.test/', duration: 90 },
    t: 10, playing: true, rate: 1, by: 'host', seq: 1,
  };
  const first = { ...room, playback, stateReceivedAt: 100, drift: 0 };
  const later = { ...first, playback: { ...playback, t: 11 }, stateReceivedAt: 1100, drift: 0.1 };
  expect(roomSnapshot(later)).toEqual(roomSnapshot(first));
  expect(roomSnapshot({ ...later, phase: 'reconnecting' })).not.toEqual(roomSnapshot(first));
});

it('recognizes the same iframe path across network snapshots and notices mirror changes', () => {
  const first = [{ index: 0, url: 'https://example.test/one' }];
  expect(sameSitePlayer(first, [{ ...first[0]! }])).toBe(true);
  expect(sameSitePlayer(first, [{ index: 0, url: 'https://example.test/two' }])).toBe(false);
  expect(sameSitePlayer(first, undefined)).toBe(false);
});
