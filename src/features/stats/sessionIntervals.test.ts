import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionTracker } from './sessionTracker';
import { addPeerTime, closeSession, openSession } from '../../db/repo/stats';

vi.mock('../../db/repo/stats', () => ({ addPeerTime: vi.fn(async () => true),
  closeSession: vi.fn(async () => true), openSession: vi.fn(async () => true), heartbeatSession: vi.fn(async () => true) }));
vi.mock('../../db/repo/friends', () => ({ touchFriendMeet: vi.fn(async () => true) }));
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 11, 12, 12)); vi.clearAllMocks(); });
afterEach(() => vi.useRealTimers());
const peer = (userId: string) => ({ userId, name: userId });
const tracker = () => new SessionTracker({ code: 'ROOM', mode: 'site', isPlaying: () => false, isMicOn: () => false });
function total(id: string, field: 'secondsTotal' | 'secondsWatch' | 'secondsVoice') {
  return vi.mocked(addPeerTime).mock.calls.filter(([input]) => input.peerUserId === id)
    .reduce((sum, [input]) => sum + (input[field] ?? 0), 0);
}

describe('session interval ownership', () => {
  it('accounts initial peers, joins and departures at their actual times', async () => {
    const session = tracker();
    await session.start(null, [peer('a')]);
    await vi.advanceTimersByTimeAsync(29000);
    await session.updatePeers([peer('b')]);
    await vi.advanceTimersByTimeAsync(1000);
    await session.stop('left');
    expect(total('a', 'secondsTotal')).toBe(29);
    expect(total('b', 'secondsTotal')).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('splits play/mic intervals and preserves fractional seconds at stop', async () => {
    const session = tracker();
    await session.start(null, [peer('a')]);
    await vi.advanceTimersByTimeAsync(500);
    session.updateActivity(true, false);
    await vi.advanceTimersByTimeAsync(1250);
    session.updateActivity(false, true);
    await vi.advanceTimersByTimeAsync(750);
    await session.stop('left');
    expect(total('a', 'secondsTotal')).toBe(2.5);
    expect(total('a', 'secondsWatch')).toBe(1.25);
    expect(total('a', 'secondsVoice')).toBe(.75);
  });
  it('closes after a delayed open and cannot leave a timer after stop', async () => {
    let resolve!: (value: boolean) => void;
    vi.mocked(openSession).mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const session = tracker();
    const starting = session.start(null, [peer('a')]);
    await Promise.resolve();
    const stopping = session.stop('left');
    expect(vi.getTimerCount()).toBe(0);
    expect(closeSession).not.toHaveBeenCalled();
    resolve(true);
    await starting;
    await stopping;
    await session.stop('left');
    expect(closeSession).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it('splits a tick across local midnight', async () => {
    vi.setSystemTime(new Date(2026, 11, 12, 23, 59, 59));
    const session = tracker();
    await session.start(null, [peer('a')]);
    await vi.advanceTimersByTimeAsync(2500);
    await session.stop('left');
    const time = vi.mocked(addPeerTime).mock.calls.map(([input]) => input).filter((input) => input.secondsTotal > 0);
    expect(time.map((input) => [new Date(input.at!).getDate(), input.secondsTotal])).toEqual([[12, 1], [13, 1.5]]);
  });
});
