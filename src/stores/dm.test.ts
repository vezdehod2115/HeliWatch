import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DmMessage } from '../db/repo/dm';

const repo = vi.hoisted(() => ({ conversation: vi.fn(), last: vi.fn(), image: vi.fn() }));
vi.mock('../db/repo/dm', () => ({ listConversation: repo.conversation, listLastMessages: repo.last, setDmStatus: vi.fn() }));
vi.mock('../db/repo/media', () => ({ mediaImageUrl: repo.image }));
import { useDmStore } from './dm';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function message(peer: string, id = peer, image = false): DmMessage {
  return { id, peerUserId: peer, dir: 'in', kind: image ? 'image' : 'text', body: id,
    imagePath: image ? `media/${id}.jpg` : null, ts: 1, status: 'delivered', sig: null };
}

beforeEach(() => {
  useDmStore.getState().closePeer();
  vi.resetAllMocks();
  repo.last.mockResolvedValue(new Map());
  repo.image.mockImplementation(async () => URL.createObjectURL(new Blob(['photo'])));
});
afterEach(() => useDmStore.getState().closePeer());

it.each([['a', 'b'], ['b', 'a']])('не подменяет диалог %s после перехода к %s', async (first, second) => {
  const slow = deferred<DmMessage[]>();
  repo.conversation.mockImplementation(async (peer) => peer === first ? slow.promise : [message(second)]);
  const old = useDmStore.getState().openPeer(first);
  await useDmStore.getState().openPeer(second);
  slow.resolve([message(first)]);
  await old;
  expect(useDmStore.getState()).toMatchObject({ activePeer: second, messages: [message(second)] });
});

it('игнорирует старую загрузку после закрытия и обновления того же диалога', async () => {
  const slow = deferred<DmMessage[]>();
  repo.conversation.mockReturnValueOnce(slow.promise).mockResolvedValue([message('a', 'new')]);
  const old = useDmStore.getState().openPeer('a');
  await useDmStore.getState().reloadActive();
  slow.resolve([message('a', 'old')]);
  await old;
  expect(useDmStore.getState().messages[0]?.id).toBe('new');
  const closing = deferred<DmMessage[]>();
  repo.conversation.mockReturnValueOnce(closing.promise);
  const load = useDmStore.getState().reloadActive();
  useDmStore.getState().closePeer();
  closing.resolve([message('a')]);
  await load;
  expect(useDmStore.getState()).toMatchObject({ activePeer: null, messages: [], images: {} });
});

it('сохраняет 200 независимых фото до закрытия диалога и освобождает их затем', async () => {
  repo.conversation.mockResolvedValue(Array.from({ length: 200 }, (_, i) => message('a', String(i), true)));
  await useDmStore.getState().openPeer('a');
  const urls = Object.values(useDmStore.getState().images);
  expect(urls).toHaveLength(200);
  await useDmStore.getState().resolveImages();
  expect(repo.image).toHaveBeenCalledTimes(200);
  expect(repo.image).toHaveBeenCalledWith('media/0.jpg', { owned: true });
  for (const url of urls) expect(await (await fetch(url)).text()).toBe('photo');
  useDmStore.getState().closePeer();
  await expect(fetch(urls[0]!)).rejects.toThrow();
});

it('отзывает запоздавшее фото старого диалога и не перезаписывает новый', async () => {
  const photo = deferred<string>();
  repo.conversation.mockImplementation(async (peer) => [message(peer, peer, true)]);
  repo.image.mockReturnValueOnce(photo.promise);
  const old = useDmStore.getState().openPeer('a');
  await vi.waitFor(() => expect(repo.image).toHaveBeenCalledTimes(1));
  await useDmStore.getState().openPeer('b');
  const url = URL.createObjectURL(new Blob(['old']));
  photo.resolve(url);
  await old;
  expect(Object.keys(useDmStore.getState().images)).toEqual(['media/b.jpg']);
  await expect(fetch(url)).rejects.toThrow();
});

it('очистка путей фото в истории освобождает ссылки открытого диалога', async () => {
  repo.conversation.mockResolvedValue([message('a', 'photo', true)]);
  await useDmStore.getState().openPeer('a');
  const url = Object.values(useDmStore.getState().images)[0]!;
  repo.conversation.mockResolvedValue([{ ...message('a', 'photo', true), imagePath: null }]);
  await useDmStore.getState().reloadActive();
  expect(useDmStore.getState().images).toEqual({});
  await expect(fetch(url)).rejects.toThrow();
});
