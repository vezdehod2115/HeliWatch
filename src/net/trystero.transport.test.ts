import { describe, expect, it, vi } from 'vitest';
import { connectTrystero } from './trystero';

const { joinRoom, getRelaySockets } = vi.hoisted(() => ({ joinRoom: vi.fn(), getRelaySockets: vi.fn() }));
vi.mock('trystero/nostr', () => ({ joinRoom, getRelaySockets, selfId: 'self' }));

function fakeRoom() {
  const peers = { present: {}, waiting: {} };
  const actions = new Map<string, {
    send: ReturnType<typeof vi.fn>;
    onMessage: ((data: unknown, context: { peerId: string }) => void) | null;
  }>();
  let onJoin: ((peerId: string) => void) | null = null;
  let finishAttach!: () => void;
  const room = {
    get onPeerJoin() { return onJoin; },
    set onPeerJoin(callback) {
      onJoin = callback;
      if (callback) Object.keys(peers).forEach((peerId) => callback(peerId));
    },
    getPeers: () => peers,
    onPeerLeave: null,
    onPeerStream: null,
    makeAction: (name: string) => {
      const action = { send: vi.fn(async () => undefined), onMessage: null };
      actions.set(name, action);
      return action;
    },
    addStream: vi.fn(() => [new Promise<void>((resolve) => { finishAttach = resolve; })]),
    removeStream: vi.fn(),
    leave: vi.fn(async () => undefined),
  };
  joinRoom.mockReturnValue(room);
  return { room, actions, finishAttach: () => finishAttach() };
}

describe('Trystero: сигналы комнаты и каналы данных', () => {
  it('использует один расширенный набор Nostr-релеев для комнаты и лобби', async () => {
    joinRoom.mockClear();
    fakeRoom();
    const lobby = await connectTrystero('nostr', 'heliwatch-lobby-v1');
    fakeRoom();
    const room = await connectTrystero('nostr', 'local-test');
    const [lobbyCall, roomCall] = joinRoom.mock.calls;
    const relayConfig = expect.objectContaining({ urls: [
      'wss://nos.lol',
      'wss://relay.snort.social',
      'wss://relay.nostr.net',
      'wss://nostrcity-club.fly.dev',
      'wss://relay.nostr.blockhenge.com',
    ] });
    expect(lobbyCall).toEqual([expect.objectContaining({ appId: 'heliwatch-v1', relayConfig }), 'heliwatch-lobby-v1']);
    expect(roomCall).toEqual([expect.objectContaining({ appId: 'heliwatch-v1', relayConfig }), 'local-test']);
    lobby.leave();
    room.leave();
  });

  it('передаёт replay уже подключённых пиров, правильно маршрутизирует JSON и бинарные данные', async () => {
    const { room, actions } = fakeRoom();
    getRelaySockets.mockReturnValue({ a: { readyState: 1 }, b: { readyState: 0 }, c: null });
    const channel = await connectTrystero('nostr', 'local-test');
    const join = vi.fn();
    const onMessage = vi.fn();
    channel.onMessage = onMessage;
    channel.onPeerJoin = join;
    expect(join.mock.calls).toEqual([['present'], ['waiting']]);
    expect(channel.knownPeers()).toEqual(['present', 'waiting']);
    expect(channel.relayCount()).toBe(1);
    const payload = { test: 'room data' };
    const bytes = new Uint8Array([1, 2, 3]).buffer;
    channel.send(payload, 'present');
    channel.sendBlob(bytes, 'waiting');
    expect(actions.get('hw')?.send).toHaveBeenCalledExactlyOnceWith(payload, { target: 'present' });
    expect(actions.get('hw-blob')?.send).toHaveBeenCalledExactlyOnceWith(bytes, { target: 'waiting' });
    actions.get('hw')?.onMessage?.(payload, { peerId: 'present' });
    expect(onMessage).toHaveBeenCalledExactlyOnceWith(payload, 'present');
    channel.leave();
    expect(room.onPeerJoin).toBeNull();
    expect(room.leave).toHaveBeenCalledOnce();
  });

  it('снимает раздачу только у выбранного пира, даже при незавершённом добавлении', async () => {
    const { room, finishAttach } = fakeRoom();
    const channel = await connectTrystero('nostr', 'local-test');
    const screen = { getVideoTracks: () => [{}] } as unknown as MediaStream;
    channel.addScreenStream?.(screen, 'present');
    expect(room.addStream).toHaveBeenCalledExactlyOnceWith(screen, { target: 'present', metadata: { kind: 'screen' } });
    channel.removeScreenStream?.(screen, 'present');
    finishAttach();
    await Promise.resolve();
    await Promise.resolve();
    expect(room.removeStream.mock.calls).toEqual([[screen, { target: 'present' }], [screen, { target: 'present' }]]);
    channel.leave();
  });
});
