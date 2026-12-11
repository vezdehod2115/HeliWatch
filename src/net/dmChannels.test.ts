import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PairRoomOptions } from './pair';

const mock = vi.hoisted(() => ({ pairId: vi.fn(), inviteId: vi.fn(), rooms: [] as Array<{
  options: PairRoomOptions; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>;
}> }));
vi.mock('./protocol', async (original) => ({ ...await original<typeof import('./protocol')>(),
  pairRoomId: mock.pairId, inviteRoomId: mock.inviteId }));
vi.mock('./trystero', () => ({ connectTrystero: vi.fn() }));
vi.mock('./pair', () => ({ PairRoom: class {
  start = vi.fn(async () => {});
  stop = vi.fn(async () => {});
  constructor(readonly options: PairRoomOptions) { mock.rooms.push(this); }
} }));
import { DmChannels, setDmChannelsActive } from './dmChannels';
const opened: DmChannels[] = [];
function channels() {
  const value = new DmChannels({ identity: { userId: 'self' } as never,
    profile: { displayName: 'Аня', nameColor: '#6ff0c4' } as never, notify: vi.fn(), onChange: vi.fn() });
  opened.push(value);
  return value;
}
function delayed() {
  let resolve!: (id: string) => void;
  const promise = new Promise<string>((done) => { resolve = done; });
  return { promise, resolve };
}
beforeEach(() => {
  setDmChannelsActive(true);
  mock.rooms.length = 0;
  mock.pairId.mockReset().mockImplementation(async (_self, friend) => `pair-${friend}`);
  mock.inviteId.mockReset().mockImplementation(async (user) => `invite-${user}`);
});
afterEach(() => { for (const value of opened.splice(0)) value.dispose(); });

it.each(['pair', 'invite', 'join'] as const)('объединяет два параллельных запуска %s', async (kind) => {
  const value = channels();
  const start = () => kind === 'pair' ? value.startPair('friend') : kind === 'invite' ? value.startInvite() : value.joinInvite('friend');
  await Promise.all([start(), start()]);
  expect(mock.rooms).toHaveLength(1);
  value.dispose();
  expect(mock.rooms[0]!.stop).toHaveBeenCalledTimes(1);
});

it.each(['pair', 'invite', 'join'] as const)('не создаёт %s после отмены вычисления ID', async (kind) => {
  const slow = delayed();
  (kind === 'pair' ? mock.pairId : mock.inviteId).mockReturnValue(slow.promise);
  const value = channels();
  const pending = kind === 'pair' ? value.startPair('a') : kind === 'invite' ? value.startInvite() : value.joinInvite('a');
  if (kind === 'pair') value.stopPair(); else value.stopInvite();
  slow.resolve('old');
  await pending;
  expect(mock.rooms).toHaveLength(0);
});

it('при смене друга, dispose и старых callbacks использует только актуальное поколение', async () => {
  const slow = delayed();
  mock.pairId.mockReturnValueOnce(slow.promise);
  const value = channels();
  const old = value.startPair('a');
  await value.startPair('b');
  slow.resolve('a');
  await old;
  expect(mock.rooms).toHaveLength(1);
  expect(mock.rooms[0]!.options.allowedUsers).toEqual(['b']);
  value.stopPair();
  mock.rooms[0]!.options.onEvent({ type: 'phase', phase: 'online' });
  expect(value.pairPhase).toBe('idle');
  const next = delayed();
  mock.inviteId.mockReturnValueOnce(next.promise);
  const start = value.startInvite();
  value.dispose();
  next.resolve('invite');
  await start;
  expect(mock.rooms).toHaveLength(1);
});

it('возобновляет нужные каналы после фона, не открывает закрытый диалог или ушедший экран', async () => {
  const dm = channels(), friends = channels(), gone = channels();
  await dm.startPair('a');
  await friends.joinInvite('inviter');
  await gone.startInvite();
  setDmChannelsActive(false);
  for (const room of mock.rooms) expect(room.stop).toHaveBeenCalledTimes(1);
  gone.dispose();
  await dm.startPair('b'); // Changing the visible conversation while suspended.
  expect(mock.rooms).toHaveLength(3);
  setDmChannelsActive(true);
  await vi.waitFor(() => expect(mock.rooms).toHaveLength(5));
  expect(mock.rooms[3]!.options.allowedUsers).toEqual(['b']);
  expect(mock.rooms[4]!.options.allowedUsers).toEqual(['inviter']);
  setDmChannelsActive(true);
  await Promise.resolve();
  expect(mock.rooms).toHaveLength(5);
  setDmChannelsActive(false);
  dm.stopPair();
  friends.dispose();
  setDmChannelsActive(true);
  await Promise.resolve();
  expect(mock.rooms).toHaveLength(5);
});
