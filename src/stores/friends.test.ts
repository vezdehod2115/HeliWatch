import { expect, it, vi } from 'vitest';

const repo = vi.hoisted(() => ({ friends: vi.fn() }));
vi.mock('../db/repo/friends', () => ({ listFriends: repo.friends }));
vi.mock('../db/repo/dm', () => ({ countUnread: async () => ({}) }));
vi.mock('../db/repo/outbox', () => ({ countOutbox: async () => 0 }));
vi.mock('../net/dm', () => ({ readDmReadMarks: async () => ({}), readFriendRequests: async () => [] }));
import { useFriendsStore } from './friends';

it('сохраняет заблокированного друга в списке для разблокировки и обновляет допуск каналов', async () => {
  repo.friends.mockResolvedValue([{ userId: 'friend', blocked: true }]);
  await useFriendsStore.getState().refresh();
  expect(repo.friends).toHaveBeenCalledWith(true);
  expect(useFriendsStore.getState().friends).toEqual([{ userId: 'friend', blocked: true }]);
  expect(useFriendsStore.getState().blockedIds).toEqual(['friend']);
  repo.friends.mockResolvedValue([{ userId: 'friend', blocked: false }]);
  await useFriendsStore.getState().refresh();
  expect(useFriendsStore.getState().friends).toEqual([{ userId: 'friend', blocked: false }]);
  expect(useFriendsStore.getState().blockedIds).toEqual([]);
});
