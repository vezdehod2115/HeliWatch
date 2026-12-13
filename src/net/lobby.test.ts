import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  LOBBY_CARD_TTL_MS,
  LOBBY_ROOM_ID,
  createEnvelope,
  type Envelope,
  type LobbyCard,
} from './protocol';
import { createIdentity, signEnvelope, type Identity } from './identity';
import { LobbyClient, LobbyPublisher, type LobbyEvent } from './lobby';
import type { Channel } from './transport';

class FakeChannel implements Channel {
  readonly selfId: string;
  readonly strategy = 'fake';
  onPeerJoin: ((peerId: string) => void) | null = null;
  onPeerLeave: ((peerId: string) => void) | null = null;
  onMessage: ((data: unknown, peerId: string) => void) | null = null;
  onBlobMessage: ((data: unknown, peerId: string) => void) | null = null;
  onPeerStream:
    | ((stream: MediaStream, peerId: string, metadata?: unknown) => void)
    | null = null;
  readonly peers = new Map<string, FakeChannel>();

  constructor(selfId: string) {
    this.selfId = selfId;
  }

  send(data: unknown, to?: string): void {
    const copy = JSON.parse(JSON.stringify(data)) as unknown;
    const targets = to ? [this.peers.get(to)] : [...this.peers.values()];
    for (const target of targets) {
      target?.onMessage?.(copy, this.selfId);
    }
  }

  sendBlob(): void {
    // Лобби не использует бинарные сообщения.
  }

  knownPeers(): string[] {
    return [...this.peers.keys()];
  }

  relayCount(): number {
    return 1;
  }

  leave(): void {
    for (const peer of this.peers.values()) {
      peer.peers.delete(this.selfId);
    }
    this.peers.clear();
  }

  link(other: FakeChannel): void {
    this.peers.set(other.selfId, other);
    other.peers.set(this.selfId, this);
    this.onPeerJoin?.(other.selfId);
    other.onPeerJoin?.(this.selfId);
  }
}

const CARD: LobbyCard = {
  code: 'ABC234',
  title: 'Вечерний сериал',
  mode: 'site',
  closed: false,
  limit: 4,
  count: 2,
  hasPassword: true,
  knock: true,
  hostUserId: '',
  updatedAt: 0,
};

async function settle(client: LobbyClient, rounds = 8): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    await client.whenIdle();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  await client.whenIdle();
}

async function createLobby(options: {
  card?: Partial<LobbyCard> | null;
  isBlockedHost?: (userId: string) => boolean;
} = {}): Promise<{
  identity: Identity;
  publisherChannel: FakeChannel;
  clientChannel: FakeChannel;
  publisher: LobbyPublisher;
  client: LobbyClient;
  clock: { value: number };
  events: Array<{ type: string; message?: string }>;
}> {
  const clock = { value: 1_700_000_000_000 };
  const now = () => clock.value;
  const identity = await createIdentity();
  const publisherChannel = new FakeChannel('peer-host');
  const clientChannel = new FakeChannel('peer-viewer');
  const events: Array<{ type: string; message?: string }> = [];

  const makeCard = (): LobbyCard | null => {
    if (options.card === null) {
      return null;
    }
    return {
      ...CARD,
      hostUserId: identity.userId,
      updatedAt: clock.value,
      ...options.card,
    };
  };

  const publisher = new LobbyPublisher({
    identity,
    card: makeCard,
    connect: async () => publisherChannel,
    now,
    autoTimers: false,
  });
  const client = new LobbyClient({
    connect: async () => clientChannel,
    onEvent: (event) => events.push(event as { type: string; message?: string }),
    now,
    autoTimers: false,
    isBlockedHost: options.isBlockedHost,
  });

  return {
    identity,
    publisherChannel,
    clientChannel,
    publisher,
    client,
    clock,
    events,
  };
}

const clients: LobbyClient[] = [];
const publishers: LobbyPublisher[] = [];

afterEach(() => {
  for (const client of clients.splice(0)) {
    client.stop();
  }
  for (const publisher of publishers.splice(0)) {
    publisher.stop();
  }
  vi.useRealTimers();
});

describe('жизненный цикл поиска в лобби', () => {
  it('не публикует неизменный список и отменяет все таймеры и подключение при остановке', async () => {
    vi.useFakeTimers();
    const channel = new FakeChannel('viewer');
    const leave = vi.spyOn(channel, 'leave');
    const connect = vi.fn(async () => channel);
    const onEvent = vi.fn<(event: LobbyEvent) => void>();
    const client = new LobbyClient({ connect, onEvent });
    clients.push(client);

    await client.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onEvent.mock.calls.filter(([event]) => event.type === 'cards')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(2);

    client.stop();
    expect(leave).toHaveBeenCalledTimes(1);
    expect(channel.onMessage).toBeNull();
    expect(channel.onPeerJoin).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it.each(['resolve', 'reject'] as const)(
    'игнорирует поздний %s после stop и восстанавливает одно подключение',
    async (result) => {
      vi.useFakeTimers();
      const lateChannel = new FakeChannel('old');
      const currentChannel = new FakeChannel('new');
      const leaveLate = vi.spyOn(lateChannel, 'leave');
      let resolveOld!: (channel: Channel) => void;
      let rejectOld!: (error: Error) => void;
      const pending = new Promise<Channel>((resolve, reject) => {
        resolveOld = resolve;
        rejectOld = reject;
      });
      const connect = vi.fn(async () => currentChannel as Channel).mockReturnValueOnce(pending);
      const onEvent = vi.fn<(event: LobbyEvent) => void>();
      const client = new LobbyClient({ connect, onEvent });
      clients.push(client);

      const old = client.start();
      await Promise.resolve();
      expect(connect).toHaveBeenCalledTimes(1);
      client.stop();
      const newRun = client.start();
      await client.start();
      expect(connect).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      if (result === 'resolve') resolveOld(lateChannel);
      else rejectOld(new Error('late failure'));
      await Promise.all([old, newRun]);

      expect(leaveLate).toHaveBeenCalledTimes(result === 'resolve' ? 1 : 0);
      expect(lateChannel.onMessage).toBeNull();
      expect(currentChannel.onMessage).toBeTypeOf('function');
      expect(connect.mock.calls).toHaveLength(2);
      expect(onEvent.mock.calls.map(([event]) => event.type === 'phase' ? event.phase : event.type))
        .toEqual(['connecting', 'closed', 'connecting', 'open', 'strategy']);
      expect(vi.getTimerCount()).toBe(2);
    },
  );

  it('ждёт закрытия старого подключения при перемонтировании главной', async () => {
    const channel = new FakeChannel('shared');
    const leave = vi.spyOn(channel, 'leave');
    let resolveOld!: (channel: Channel) => void;
    const pending = new Promise<Channel>((resolve) => { resolveOld = resolve; });
    const connect = vi.fn(async (): Promise<Channel> => {
      expect(leave).toHaveBeenCalledTimes(1);
      return channel;
    }).mockReturnValueOnce(pending);
    const options = { connect, onEvent: () => undefined, autoTimers: false };
    const old = new LobbyClient(options);
    const current = new LobbyClient(options);
    clients.push(old, current);

    const opening = old.start();
    await Promise.resolve();
    old.stop();
    const reopening = current.start();
    expect(connect).toHaveBeenCalledTimes(1);
    resolveOld(channel);
    await Promise.all([opening, reopening]);

    expect(leave).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(current.phase).toBe('open');
    expect(channel.onMessage).toBeTypeOf('function');
  });

  it('отменяет отложенную попытку после перебора стратегий', async () => {
    vi.useFakeTimers();
    const connect = vi.fn(async () => { throw new Error('offline'); });
    const client = new LobbyClient({ connect, onEvent: () => undefined });
    clients.push(client);

    await client.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(client.phase).toBe('error');
    expect(connect).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(2);

    client.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('продлевает TTL повторным объявлением и публикует изменения блок-листа', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    const identity = await createIdentity();
    const channel = new FakeChannel('viewer');
    const onEvent = vi.fn<(event: LobbyEvent) => void>();
    let blocked = false;
    const client = new LobbyClient({
      connect: async () => channel,
      isBlockedHost: () => blocked,
      onEvent,
    });
    clients.push(client);
    await client.start();

    const announce = async (updatedAt: number) => {
      const envelope = createEnvelope('lobby-announce', {
        card: { ...CARD, hostUserId: identity.userId, updatedAt },
      }, identity.userId, LOBBY_ROOM_ID);
      envelope.sig = await signEnvelope(envelope, identity.privateJwk);
      channel.onMessage?.(envelope, 'host');
      await client.whenIdle();
    };
    const cardEvents = () => onEvent.mock.calls.flatMap(([event]) => event.type === 'cards' ? [event.cards.length] : []);
    await announce(Date.now());
    await vi.advanceTimersByTimeAsync(25_000);
    const refreshedAt = Date.now();
    await announce(refreshedAt);
    expect(client.cardList[0]?.updatedAt).toBe(refreshedAt);
    expect(cardEvents()).toEqual([1]);

    blocked = true;
    client.refreshCards();
    client.refreshCards();
    blocked = false;
    client.refreshCards();
    expect(cardEvents()).toEqual([1, 0, 1]);

    await vi.advanceTimersByTimeAsync(LOBBY_CARD_TTL_MS);
    expect(cardEvents()).toEqual([1, 0, 1]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(cardEvents()).toEqual([1, 0, 1, 0]);
  });
});

describe('лобби: карточки и подписи', () => {
  it('подписанная карточка хоста доходит до браузера', async () => {
    const { publisher, client, publisherChannel, clientChannel } = await createLobby();
    clients.push(client);
    publishers.push(publisher);
    publisherChannel.link(clientChannel);

    await client.start();
    await publisher.start();
    await settle(client);

    expect(client.cardList).toHaveLength(1);
    const card = client.cardList[0];
    expect(card?.code).toBe('ABC234');
    expect(card?.title).toBe('Вечерний сериал');
    expect(card?.hasPassword).toBe(true);
    expect(card?.knock).toBe(true);
  });

  it('карточка с испорченной подписью отбрасывается', async () => {
    const { identity, publisher, client, publisherChannel, clientChannel, clock } =
      await createLobby();
    clients.push(client);
    publishers.push(publisher);
    publisherChannel.link(clientChannel);
    await client.start();
    await publisher.start();
    await settle(client);

    const forged: Envelope = createEnvelope(
      'lobby-announce',
      { card: { ...CARD, hostUserId: identity.userId, title: 'Взлом', updatedAt: clock.value } },
      identity.userId,
      LOBBY_ROOM_ID,
      { now: clock.value + 6000 },
    );
    forged.sig = await signEnvelope(forged, identity.privateJwk);
    // Подменяем содержимое после подписи.
    (forged.d as { card: LobbyCard }).card.title = 'Подмена';
    clientChannel.onMessage?.(forged, publisherChannel.selfId);
    await settle(client);

    expect(client.cardList).toHaveLength(1);
    expect(client.cardList[0]?.title).toBe('Вечерний сериал');
  });

  it('карточка исчезает по TTL 70 секунд', async () => {
    const { publisher, client, publisherChannel, clientChannel, clock } = await createLobby();
    clients.push(client);
    publishers.push(publisher);
    publisherChannel.link(clientChannel);
    await client.start();
    await publisher.start();
    await settle(client);
    expect(client.cardList).toHaveLength(1);

    clock.value += 71_000;
    expect(client.cardList).toHaveLength(0);
  });

  it('спам карточками режется: не чаще одной публикации в 5 секунд', async () => {
    const { identity, publisher, client, publisherChannel, clientChannel, clock } =
      await createLobby();
    clients.push(client);
    publishers.push(publisher);
    publisherChannel.link(clientChannel);
    await client.start();
    await publisher.start();
    await settle(client);
    expect(client.cardList[0]?.title).toBe('Вечерний сериал');

    const spam: Envelope = createEnvelope(
      'lobby-update',
      {
        card: {
          ...CARD,
          hostUserId: identity.userId,
          title: 'Спам',
          updatedAt: clock.value + 1000,
        },
      },
      identity.userId,
      LOBBY_ROOM_ID,
      { now: clock.value + 1000 },
    );
    spam.sig = await signEnvelope(spam, identity.privateJwk);
    clientChannel.onMessage?.(spam, publisherChannel.selfId);
    await settle(client);
    expect(client.cardList[0]?.title).toBe('Вечерний сериал');

    // Через 5 секунд та же карточка уже принимается.
    clock.value += 6000;
    clientChannel.onMessage?.(spam, publisherChannel.selfId);
    await settle(client);
    expect(client.cardList[0]?.title).toBe('Спам');
  });

  it('lobby-probe заставляет хоста прислать карточку', async () => {
    const { publisher, client, publisherChannel, clientChannel } = await createLobby();
    clients.push(client);
    publishers.push(publisher);
    await client.start();
    await publisher.start();
    // Связываем после старта: хост уже в лобби, гость «приходит» позже.
    publisherChannel.link(clientChannel);
    await settle(client);
    expect(client.cardList).toHaveLength(1);
  });

  it('lobby-remove снимает карточку, а закрытая комната не публикуется', async () => {
    const { publisher, client, publisherChannel, clientChannel } = await createLobby();
    clients.push(client);
    publishers.push(publisher);
    publisherChannel.link(clientChannel);
    await client.start();
    await publisher.start();
    await settle(client);
    expect(client.cardList).toHaveLength(1);

    publisher.remove();
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    await settle(client);
    expect(client.cardList).toHaveLength(0);

    const closed = await createLobby({ card: { closed: true } });
    clients.push(closed.client);
    publishers.push(closed.publisher);
    closed.publisherChannel.link(closed.clientChannel);
    await closed.client.start();
    await closed.publisher.start();
    await settle(closed.client);
    expect(closed.client.cardList).toHaveLength(0);
  });

  it('карточку лобби может удалить только подписавший её владелец', async () => {
    const { identity, publisher, client, publisherChannel, clientChannel, clock } = await createLobby();
    publishers.push(publisher);
    clients.push(client);
    publisherChannel.link(clientChannel);
    await client.start();
    await publisher.start();
    await settle(client);
    expect(client.cardList).toHaveLength(1);

    const attacker = await createIdentity();
    const forgedRemove: Envelope = createEnvelope('lobby-remove', {
      card: { ...CARD, code: 'ABC234', hostUserId: attacker.userId },
    }, attacker.userId, LOBBY_ROOM_ID, { now: clock.value });
    forgedRemove.sig = await signEnvelope(forgedRemove, attacker.privateJwk);
    clientChannel.onMessage?.(forgedRemove, publisherChannel.selfId);
    await settle(client);
    expect(client.cardList[0]?.hostUserId).toBe(identity.userId);
  });

  it('карточки заблокированных хостов не показываются', async () => {
    const { identity, publisher, client, publisherChannel, clientChannel } =
      await createLobby({ isBlockedHost: (userId) => userId === identity.userId });
    clients.push(client);
    publishers.push(publisher);
    publisherChannel.link(clientChannel);
    await client.start();
    await publisher.start();
    await settle(client);
    expect(client.cardList).toHaveLength(0);
  });
});
