import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { touchFriendMeet } from '../../db/repo/friends';
import { addPeerTime, closeSession, heartbeatSession, openSession } from '../../db/repo/stats';
import { SessionTracker, STATS_TICK_MS } from './sessionTracker';

vi.mock('../../db/repo/friends', () => ({ touchFriendMeet: vi.fn() }));
vi.mock('../../db/repo/stats', () => ({
  addPeerTime: vi.fn(),
  closeSession: vi.fn(),
  heartbeatSession: vi.fn(),
  openSession: vi.fn(),
}));

const peer = { userId: 'guest', name: 'Гость' };

function createTracker() {
  return new SessionTracker({
    code: 'ROOM',
    mode: 'site',
    isPlaying: () => true,
    isMicOn: () => false,
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const write of [openSession, heartbeatSession, closeSession, addPeerTime, touchFriendMeet]) {
    vi.mocked(write).mockResolvedValue(true);
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('SessionTracker', () => {
  it.each([
    ['открывается сессия', openSession],
    ['записывается первая встреча', addPeerTime],
  ] as const)('закрывает сессию при выходе, пока %s', async (_, write) => {
    let finishWrite!: (result: boolean) => void;
    const pending = new Promise<boolean>((resolve) => {
      finishWrite = resolve;
    });
    vi.mocked(write).mockReturnValueOnce(pending);

    const tracker = createTracker();
    const started = tracker.start(null, [peer]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(write).toHaveBeenCalledOnce();

    const endedAt = Date.now();
    const stopped = tracker.stop('left');
    await tracker.stop('timeout');
    await vi.advanceTimersByTimeAsync(STATS_TICK_MS);
    expect(closeSession).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    finishWrite(true);
    await Promise.all([started, stopped]);
    expect(closeSession).toHaveBeenCalledExactlyOnceWith(tracker.sessionId, endedAt, 'left');
    // The guest was present for one second before stop, even while SQLite was opening.
    expect(vi.mocked(addPeerTime).mock.calls.map(([time]) => time)).toEqual([
      expect.objectContaining({ peerUserId: peer.userId, secondsTotal: 0, newSession: true }),
      expect.objectContaining({ peerUserId: peer.userId, secondsTotal: 1, secondsWatch: 1, secondsVoice: 0 }),
    ]);
    expect(touchFriendMeet).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(STATS_TICK_MS * 2);
    expect(heartbeatSession).not.toHaveBeenCalled();
  });

  it('пишет heartbeat, дописывает остаток и очищает интервал при выходе', async () => {
    const tracker = createTracker();
    await tracker.start(null, [peer]);
    await tracker.start(null, [peer]);
    await tracker.updatePeers([peer]);

    expect(openSession).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(STATS_TICK_MS);
    expect(heartbeatSession).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(5000);
    const endedAt = Date.now();

    await tracker.stop('left');
    await tracker.stop('timeout');
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(STATS_TICK_MS * 2);

    expect(heartbeatSession).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenCalledExactlyOnceWith(tracker.sessionId, endedAt, 'left');
    expect(touchFriendMeet).toHaveBeenCalledOnce();
    expect(vi.mocked(addPeerTime).mock.calls.map(([time]) => time)).toEqual([
      expect.objectContaining({ peerUserId: peer.userId, secondsTotal: 0, newSession: true }),
      expect.objectContaining({ peerUserId: peer.userId, secondsTotal: 30, secondsWatch: 30, secondsVoice: 0 }),
      expect.objectContaining({ peerUserId: peer.userId, secondsTotal: 5, secondsWatch: 5, secondsVoice: 0 }),
    ]);
  });
});
