import { describe, expect, it, vi } from 'vitest';
import {
  createEnvelope,
  generateRelayRoomCode,
  generateRoomCode,
  type Envelope,
  type HelloData,
  type JoinData,
  type ProfilePayload,
  type PlaybackSample,
  type RoomMode,
} from './protocol';
import { sha256Hex } from './blobs';
import { createIdentity, signEnvelope } from './identity';
import { RoomClient, type RoomEvent } from './room';
import type { Channel } from './transport';

const profile = (name: string): ProfilePayload => ({ name, color: '#6ff0c4' });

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
  readonly received: unknown[] = [];
  readonly receivedBlobs: unknown[] = [];
  /** Записи вызовов голосового API: проверяем replaceTrack без renegotiation. */
  readonly streamCalls: string[] = [];
  readonly removedVoicePeers: string[] = [];
  /** Записи видеопотока: addScreenStream/removeScreenStream (этап 5). */
  readonly screenStreams: MediaStream[] = [];
  readonly removedScreenStreams: MediaStream[] = [];
  micTrack: MediaStreamTrack | null = null;
  mutedCalls: boolean[] = [];

  constructor(selfId: string, private readonly relays = 1) {
    this.selfId = selfId;
  }

  send(data: unknown, to?: string): void {
    const copy = JSON.parse(JSON.stringify(data)) as unknown;
    const targets = to ? [this.peers.get(to)] : [...this.peers.values()];
    for (const target of targets) {
      target?.received.push(copy);
      target?.onMessage?.(copy, this.selfId);
    }
  }

  sendBlob(data: ArrayBuffer, to?: string): void {
    const copy = data.slice(0);
    const targets = to ? [this.peers.get(to)] : [...this.peers.values()];
    for (const target of targets) {
      target?.receivedBlobs.push(copy);
      target?.onBlobMessage?.(copy, this.selfId);
    }
  }

  addVoiceStream(stream: MediaStream, peerId: string): void {
    this.micTrack = stream.getAudioTracks()[0] ?? null;
    this.streamCalls.push(peerId);
  }

  removeVoiceStream(peerId: string): void {
    this.removedVoicePeers.push(peerId);
  }

  addScreenStream(stream: MediaStream): void {
    this.screenStreams.push(stream);
  }

  removeScreenStream(stream: MediaStream): void {
    this.removedScreenStreams.push(stream);
  }

  setMicMuted(track: MediaStreamTrack, muted: boolean): void {
    this.mutedCalls.push(muted);
    void track;
  }

  knownPeers(): string[] {
    return [...this.peers.keys()];
  }

  relayCount(): number {
    return this.relays;
  }

  leave(): void {
    for (const peer of this.peers.values()) {
      peer.peers.delete(this.selfId);
    }
    this.peers.clear();
  }

  link(other: FakeChannel, announce = true): void {
    this.peers.set(other.selfId, other);
    other.peers.set(this.selfId, this);
    if (announce) {
      this.onPeerJoin?.(other.selfId);
      other.onPeerJoin?.(this.selfId);
    }
  }

  unlink(other: FakeChannel): void {
    this.peers.delete(other.selfId);
    other.peers.delete(this.selfId);
    this.onPeerLeave?.(other.selfId);
    other.onPeerLeave?.(this.selfId);
  }
}

class FakeRelayChannel extends FakeChannel {
  readonly allowed = new Set<string>();

  setRelayMediaPeer(peerId: string, allowed: boolean): void {
    if (allowed) this.allowed.add(peerId);
    else this.allowed.delete(peerId);
  }

  sendBulk(data: unknown, to: string, isPending: () => boolean): boolean {
    if (!this.allowed.has(to) || !isPending()) return false;
    this.send(data, to);
    return true;
  }
}

const SAMPLE: PlaybackSample = {
  playing: true,
  time: 12,
  rate: 1,
  duration: 100,
};

async function settle(...clients: RoomClient[]): Promise<void> {
  for (let round = 0; round < 12; round += 1) {
    await Promise.all(clients.map((client) => client.whenIdle()));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
  await Promise.all(clients.map((client) => client.whenIdle()));
}

async function createPair(
  mode: RoomMode = 'site',
  beforeSettle?: (hostChannel: FakeChannel, guestChannel: FakeChannel) => void,
  now?: () => number,
): Promise<{
  host: RoomClient;
  guest: RoomClient;
  hostChannel: FakeChannel;
  guestChannel: FakeChannel;
  hostEvents: RoomEvent[];
  guestEvents: RoomEvent[];
}> {
  const code = generateRoomCode(new Uint8Array([1, 2, 3, 4, 5, 6]));
  const hostIdentity = await createIdentity();
  const guestIdentity = await createIdentity();
  const hostChannel = new FakeChannel('peer-host');
  const guestChannel = new FakeChannel('peer-guest');
  const hostEvents: RoomEvent[] = [];
  const guestEvents: RoomEvent[] = [];

  const host = new RoomClient({
    code,
    role: 'host',
    mode,
    identity: hostIdentity,
    profile: profile('Хост'),
    connect: async () => hostChannel,
    onEvent: (event) => hostEvents.push(event),
    initialUrl: mode === 'site' ? 'https://example.com/' : undefined,
    now,
    autoTimers: false,
  });
  const guest = new RoomClient({
    code,
    role: 'guest',
    // Гость не знает режим до welcome: начальный режим перезапишет хост.
    mode: 'site',
    identity: guestIdentity,
    profile: profile('Гость'),
    connect: async () => guestChannel,
    onEvent: (event) => guestEvents.push(event),
    now,
    autoTimers: false,
  });

  await host.start();
  await guest.start();
  hostChannel.link(guestChannel);
  beforeSettle?.(hostChannel, guestChannel);
  await settle(host, guest);
  return { host, guest, hostChannel, guestChannel, hostEvents, guestEvents };
}

describe('RoomClient: выход до подключения', () => {
  it('закрывает запоздалый канал без запуска таймеров комнаты', async () => {
    const identity = await createIdentity();
    const channel = new FakeChannel('peer-late');
    const channelLeft = vi.spyOn(channel, 'leave');
    let completeConnect!: (channel: Channel) => void;
    let markConnecting!: () => void;
    const connecting = new Promise<void>((resolve) => { markConnecting = resolve; });
    const client = new RoomClient({
      code: generateRoomCode(new Uint8Array([1, 2, 3, 4, 5, 6])),
      role: 'guest',
      mode: 'site',
      identity,
      profile: profile('Гость'),
      onEvent: () => undefined,
      connect: () => new Promise<Channel>((resolve) => {
        completeConnect = resolve;
        markConnecting();
      }),
    });
    vi.useFakeTimers();
    try {
      const starting = client.start();
      await connecting;
      await client.stop();
      completeConnect(channel);
      await starting;
      expect(client.phase).toBe('closed');
      expect(channelLeft).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RoomClient: жизненный цикл канала', () => {
  it('переходит на следующую стратегию после reject и после нуля релеев, не дублируя попытки', async () => {
    const identity = await createIdentity();
    const noRelay = new FakeChannel('peer-mqtt', 0);
    const leaveNoRelay = vi.spyOn(noRelay, 'leave');
    const healthy = new FakeChannel('peer-torrent');
    const connect = vi.fn<(strategy: string, roomId: string) => Promise<Channel>>()
      .mockRejectedValueOnce(new Error('relay unavailable'))
      .mockResolvedValueOnce(noRelay)
      .mockResolvedValueOnce(healthy);
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const room = new RoomClient({
      code: generateRoomCode(), role: 'host', mode: 'site', identity,
      profile: profile('Хост'), connect, onEvent: () => undefined,
    });
    vi.useFakeTimers();
    try {
      await Promise.all([room.start(), room.start()]);
      expect(room.phase).toBe('reconnecting');
      expect(connect.mock.calls.map(([strategy]) => strategy)).toEqual(['nostr']);
      await vi.advanceTimersByTimeAsync(2000);
      expect(connect.mock.calls.map(([strategy]) => strategy)).toEqual(['nostr', 'mqtt']);
      await vi.advanceTimersByTimeAsync(8000);
      expect(room.phase).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(4000);
      expect(connect.mock.calls.map(([strategy]) => strategy)).toEqual(['nostr', 'mqtt', 'torrent']);
      expect(leaveNoRelay).toHaveBeenCalledOnce();
      expect(room.phase).toBe('joined');
      const leaving = room.stop();
      await vi.advanceTimersByTimeAsync(25);
      await leaving;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warning.mockRestore();
      vi.useRealTimers();
    }
  });

  it('не застревает на открытом реле без хоста и позволяет начать поиск заново', async () => {
    const channels = ['silent-nostr', 'silent-mqtt', 'silent-torrent', 'retry-nostr']
      .map((id) => new FakeChannel(id));
    // Даже WebRTC-канал с другим гостем не означает, что найден хост.
    channels[1]!.link(new FakeChannel('other-guest'), false);
    const leaves = channels.map((channel) => vi.spyOn(channel, 'leave'));
    let attempt = 0;
    const connect = vi.fn(async (_strategy: string, _roomId: string) => channels[attempt++]!);
    const events: RoomEvent[] = [];
    const client = new RoomClient({
      code: generateRoomCode(), role: 'guest', mode: 'site', identity: await createIdentity(),
      profile: profile('Гость'), connect, onEvent: (event) => events.push(event),
    });
    vi.useFakeTimers();
    try {
      await client.start();
      await vi.advanceTimersByTimeAsync(23_999);
      expect(client.phase).toBe('connecting');
      expect(connect.mock.calls.map(([strategy]) => strategy)).toEqual(['nostr']);
      await vi.advanceTimersByTimeAsync(1);
      expect(client.phase).toBe('reconnecting');
      await vi.advanceTimersByTimeAsync(54_000);
      expect(connect.mock.calls.map(([strategy]) => strategy)).toEqual(['nostr', 'mqtt', 'torrent']);
      expect(client.phase).toBe('unavailable');
      expect(events).toContainEqual({ type: 'phase', phase: 'unavailable', message: expect.stringContaining('Хост не ответил') });
      leaves.slice(0, 3).forEach((leave) => expect(leave).toHaveBeenCalledOnce());
      expect(vi.getTimerCount()).toBe(0);

      await Promise.all([client.retryConnection(), client.retryConnection()]);
      expect(client.phase).toBe('connecting');
      expect(connect.mock.calls.map(([strategy]) => strategy)).toEqual(['nostr', 'mqtt', 'torrent', 'nostr']);
      const leaving = client.stop();
      await vi.advanceTimersByTimeAsync(25);
      await leaving;
      expect(leaves[3]).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('не отключает пустую комнату хоста и отменяет переход на резерв, если пришёл стук', async () => {
    const code = generateRoomCode();
    const hostChannel = new FakeChannel('host-late');
    const guestChannel = new FakeChannel('guest-waiting');
    const connectHost = vi.fn(async () => hostChannel);
    const connectGuest = vi.fn(async () => guestChannel);
    let signalRequest!: () => void;
    const requested = new Promise<void>((resolve) => { signalRequest = resolve; });
    let signalJoined!: () => void;
    const joined = new Promise<void>((resolve) => { signalJoined = resolve; });
    const host = new RoomClient({
      code, role: 'host', mode: 'site', identity: await createIdentity(),
      profile: profile('Хост'), connect: connectHost, meta: { knock: true },
      onEvent: (event) => { if (event.type === 'join-request') signalRequest(); },
    });
    const guest = new RoomClient({
      code, role: 'guest', mode: 'site', identity: await createIdentity(),
      profile: profile('Гость'), connect: connectGuest,
      onEvent: (event) => { if (event.type === 'joined') signalJoined(); },
    });
    vi.useFakeTimers();
    try {
      await host.start();
      await guest.start();
      await vi.advanceTimersByTimeAsync(24_000);
      expect(guest.phase).toBe('reconnecting');
      expect(host.phase).toBe('joined');
      hostChannel.link(guestChannel);
      await requested;
      expect(guest.phase).toBe('waiting');
      await vi.advanceTimersByTimeAsync(70_000);
      expect(guest.phase).toBe('waiting');
      expect(connectHost).toHaveBeenCalledOnce();
      expect(connectGuest).toHaveBeenCalledOnce();
      expect(host.acceptJoin(guest.selfUserId)).toBe(true);
      await joined;
      expect(guest.phase).toBe('joined');
      const leaving = Promise.all([host.stop(), guest.stop()]);
      await vi.advanceTimersByTimeAsync(25);
      await leaving;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('входит даже если пира обнаружили до подписки и первое hello не было доставлено', async () => {
    const code = generateRoomCode();
    const hostChannel = new FakeChannel('host-already-there');
    const guestChannel = new FakeChannel('guest-already-there');
    hostChannel.link(guestChannel, false);
    const host = new RoomClient({
      code, role: 'host', mode: 'site', identity: await createIdentity(),
      profile: profile('Хост'), connect: async () => hostChannel, onEvent: () => undefined, autoTimers: false,
    });
    const guest = new RoomClient({
      code, role: 'guest', mode: 'site', identity: await createIdentity(),
      profile: profile('Гость'), connect: async () => guestChannel, onEvent: () => undefined, autoTimers: false,
    });
    await host.start();
    await guest.start();
    await settle(host, guest);
    expect(guest.phase).toBe('joined');
    expect(guest.hostId).toBe(host.selfUserId);
    expect(guestChannel.received.filter((frame) => (frame as Envelope).t === 'welcome')).toHaveLength(1);
  });

  it('игнорирует завершившуюся проверку места участника, если соединение уже ушло', async () => {
    const code = generateRoomCode();
    const hostChannel = new FakeChannel('host-async');
    const guestChannel = new FakeChannel('guest-async');
    let finishCheck!: (banned: boolean) => void;
    let startedCheck!: () => void;
    const checkStarted = new Promise<void>((resolve) => { startedCheck = resolve; });
    const host = new RoomClient({
      code, role: 'host', mode: 'site', identity: await createIdentity(),
      profile: profile('Хост'), connect: async () => hostChannel, onEvent: () => undefined,
      isBanned: () => new Promise<boolean>((resolve) => { finishCheck = resolve; startedCheck(); }),
      autoTimers: false,
    });
    const guest = new RoomClient({
      code, role: 'guest', mode: 'site', identity: await createIdentity(),
      profile: profile('Гость'), connect: async () => guestChannel, onEvent: () => undefined, autoTimers: false,
    });
    await host.start();
    await guest.start();
    hostChannel.link(guestChannel);
    await checkStarted;
    hostChannel.unlink(guestChannel);
    finishCheck(false);
    await settle(host, guest);
    expect(host.memberList).toHaveLength(1);
    expect(guest.phase).toBe('reconnecting');
    expect(guestChannel.received.some((frame) => (frame as Envelope).t === 'welcome')).toBe(false);
  });
});

describe('RoomClient: nonce-аутентификация и синхронизация', () => {
  it('хост и гость проходят hello → join → welcome', async () => {
    const { host, guest } = await createPair();
    expect(host.phase).toBe('joined');
    expect(guest.phase).toBe('joined');
    expect(guest.hostId).toBe(host.selfUserId);
    expect(host.memberList.map((member) => member.name).sort()).toEqual(['Гость', 'Хост']);
    expect(guest.memberList).toHaveLength(2);
    expect(guest.playback.src.url).toBe('https://example.com/');
  });

  it('play/pause/seek/rate доходят и seq растёт', async () => {
    const { host, guest } = await createPair('site', undefined, () => 10000);
    host.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);

    expect(guest.playback.playing).toBe(true);
    expect(guest.playback.t).toBe(12);
    expect(guest.playback.by).toBe(host.selfUserId);
    expect(guest.playback.seq).toBe(1);

    guest.publishAction({ kind: 'seek', t: 42 }, { ...SAMPLE, time: 42 });
    await settle(host, guest);

    expect(host.playback.t).toBe(42);
    expect(host.playback.by).toBe(guest.selfUserId);
    expect(host.playback.seq).toBe(2);

    guest.publishAction({ kind: 'rate', rate: 1.25 }, { ...SAMPLE, time: 42, rate: 1.25 });
    await settle(host, guest);

    expect(host.playback.rate).toBe(1.25);
    expect(host.playback.seq).toBe(3);
  });

  it('«Синхронизировать ко мне» перехватывает driver', async () => {
    const { host, guest } = await createPair();
    host.publishAction({ kind: 'pause' }, { ...SAMPLE, playing: false, time: 30 });
    await settle(host, guest);

    guest.takeover({ playing: false, time: 5, rate: 1, duration: 100 });
    await settle(host, guest);

    expect(guest.playback.by).toBe(guest.selfUserId);
    expect(host.playback.by).toBe(guest.selfUserId);
    expect(host.playback.t).toBe(5);
  });

  it('state с меньшим seq не применяется', async () => {
    const { host, guest, hostChannel, guestChannel } = await createPair();
    host.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);
    host.publishAction({ kind: 'seek', t: 60 }, { ...SAMPLE, time: 60 });
    await settle(host, guest);
    expect(guest.playback.seq).toBe(2);
    expect(guest.playback.t).toBe(60);

    const stale = createEnvelope(
      'state',
      {
        playing: false,
        t: 1,
        rate: 1,
        src: { mode: 'site', duration: 100 },
        seq: 1,
        by: host.selfUserId,
      },
      host.selfUserId,
      host.code,
    );
    hostChannel.send(stale, guestChannel.selfId);
    await settle(guest);

    expect(guest.playback.seq).toBe(2);
    expect(guest.playback.t).toBe(60);
  });

  it('ждёт новый снимок ведущего и движение кадров гостя при устойчивом дрейфе', async () => {
    let now = 10000;
    const { host, guest, guestEvents, hostChannel } = await createPair('site', undefined, () => now);
    host.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);

    guest.checkCorrection({ ...SAMPLE, time: 20 });
    now += 1000;
    guest.checkCorrection({ ...SAMPLE, time: 21 });
    expect(guestEvents.filter(e => e.type === 'correction')).toEqual([]);
    now += 4000;
    hostChannel.send(createEnvelope('state', { ...host.playback, t: 17 }, host.selfUserId, host.code));
    await settle(guest);
    expect(guestEvents.filter(e => e.type === 'correction')).toEqual([]);
    guest.checkCorrection({ ...SAMPLE, time: 25 });
    expect(guestEvents.filter(e => e.type === 'correction')).toEqual([
      { type: 'correction', action: { kind: 'seek', t: 17 } },
    ]);
  });

  it('не повторяет seek при задержке декодера 320 мс и сохраняет 1×', async () => {
    let now = 10000;
    const { host, guest, guestEvents, hostChannel } = await createPair('site', undefined, () => now);
    host.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);
    let lag = 1.2;
    const corrections = () => guestEvents.filter(e => e.type === 'correction');
    for (let second = 0; second < 18; second++) {
      now = 10000 + second * 1000;
      if (second && second % 5 === 0) {
        hostChannel.send(createEnvelope('state', { ...host.playback, t: 12 + second }, host.selfUserId, host.code));
        await guest.whenIdle();
      }
      if (corrections().length) lag = 0.32;
      guest.checkCorrection({ ...SAMPLE, time: 12 + second - lag });
    }
    expect(corrections()).toEqual([{ type: 'correction', action: { kind: 'seek', t: 17 } }]);
  });

  it('один опоздавший heartbeat не перематывает плеер назад даже при задержке больше секунды', async () => {
    let now = 10000;
    const { host, guest, guestEvents, hostChannel } = await createPair('site', undefined, () => now);
    host.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);
    for (let second = 1; second <= 20; second++) {
      now = 10000 + second * 1000;
      guest.checkCorrection({ ...SAMPLE, time: 12 + second });
      if (second % 5 === 0) {
        const delay = second === 5 ? 0.38 : second === 15 ? 1.2 : 0;
        hostChannel.send(createEnvelope('state', { ...host.playback, t: 12 + second - delay }, host.selfUserId, host.code));
        await guest.whenIdle();
      }
    }
    expect(guestEvents.filter(e => e.type === 'correction')).toEqual([]);
  });

  it('буферизация сбрасывает накопленный дрейф и не мешает явной паузе', async () => {
    let now = 10000;
    const { host, guest, guestEvents, hostChannel } = await createPair('site', undefined, () => now);
    host.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);
    guest.checkCorrection({ ...SAMPLE, time: 10 });
    guest.setSiteBuffering(true);
    now += 5000;
    guest.checkCorrection({ ...SAMPLE, time: 10.1 });
    hostChannel.send(createEnvelope('state', { ...host.playback, t: 17 }, host.selfUserId, host.code));
    await guest.whenIdle();
    guest.setSiteBuffering(false);
    guest.checkCorrection({ ...SAMPLE, time: 10.2 });
    now += 1100;
    guest.checkCorrection({ ...SAMPLE, time: 11.3 });
    expect(guestEvents.filter(e => e.type === 'correction')).toEqual([]);
    guest.setSiteBuffering(true);
    host.publishAction({ kind: 'pause' }, { ...SAMPLE, playing: false, time: 18.1 });
    await guest.whenIdle();
    expect(guestEvents.filter(e => e.type === 'command').at(-1)).toMatchObject({ action: { kind: 'pause' } });
  });

  it('неверная подпись join отклоняется, повторный nonce — тоже', async () => {
    const code = generateRoomCode(new Uint8Array([9, 8, 7, 6, 5, 4]));
    const hostIdentity = await createIdentity();
    const rogueIdentity = await createIdentity();
    const hostChannel = new FakeChannel('peer-host');
    const rogueChannel = new FakeChannel('peer-rogue');
    const events: RoomEvent[] = [];
    const host = new RoomClient({
      code,
      role: 'host',
      mode: 'site',
      identity: hostIdentity,
      profile: profile('Хост'),
      connect: async () => hostChannel,
      onEvent: (event) => events.push(event),
      autoTimers: false,
    });
    await host.start();

    let hostNonce = '';
    rogueChannel.onMessage = (data) => {
      const envelope = data as Envelope;
      if (envelope.t === 'hello') {
        hostNonce = (envelope.d as HelloData).nonce;
        void sendRogueHello(hostNonce);
      }
    };

    const sendRogueHello = async (nonce: string): Promise<void> => {
      const hello: HelloData = {
        nonce: 'rogue-nonce-1234567890',
        pub: rogueIdentity.publicJwk,
        userId: rogueIdentity.userId,
        host: false,
        profile: profile('Взломщик'),
        ver: 1,
      };
      rogueChannel.send(createEnvelope('hello', hello, rogueIdentity.userId, code));
      const join: JoinData = {
        nonce,
        peerId: rogueChannel.selfId,
        profile: profile('Взломщик'),
        ver: 1,
      };
      const envelope = createEnvelope('join', join, rogueIdentity.userId, code, {
        to: hostChannel.selfId,
      });
      envelope.sig = await signEnvelope(envelope, rogueIdentity.privateJwk);
      // Портим подпись уже после подписи.
      envelope.ts += 1;
      rogueChannel.send(envelope);
    };

    hostChannel.link(rogueChannel);
    await settle(host);
    expect(host.memberList).toHaveLength(1);
    expect(
      events.some((event) => event.type === 'error' && event.message.includes('неверная подпись')),
    ).toBe(true);

    // Повторяем с корректной подписью: nonce ещё не погашен — вход проходит.
    const join: JoinData = {
      nonce: hostNonce,
      peerId: rogueChannel.selfId,
      profile: profile('Взломщик'),
      ver: 1,
    };
    const valid = createEnvelope('join', join, rogueIdentity.userId, code, {
      to: hostChannel.selfId,
    });
    valid.sig = await signEnvelope(valid, rogueIdentity.privateJwk);
    rogueChannel.send(valid);
    await settle(host);
    expect(host.memberList).toHaveLength(2);

    // Тот же nonce второй раз: хост обязан отклонить.
    const replay = { ...valid, id: '01J00000000000000000000001' };
    replay.sig = await signEnvelope(replay, rogueIdentity.privateJwk);
    rogueChannel.send(replay);
    await settle(host);

    const denied = rogueChannel.received.filter(
      (message) => (message as Envelope).t === 'join-deny',
    );
    expect(denied.length).toBeGreaterThan(0);
    const lastDenied = denied[denied.length - 1] as Envelope<{ reason: string }>;
    expect(lastDenied.d.reason).toBe('nonce-replayed');
  });
});

describe('RoomClient: чат, реакции, «печатает…»', () => {
  it('сообщение доходит до собеседника с именем и цветом', async () => {
    const { host, guest, guestEvents } = await createPair();
    const sent = host.sendChat('Привет из комнаты');
    expect(sent?.self).toBe(true);
    expect(sent?.text).toBe('Привет из комнаты');
    await settle(host, guest);

    const chat = guestEvents.find((event) => event.type === 'chat');
    expect(chat).toBeDefined();
    if (chat?.type === 'chat') {
      expect(chat.message.text).toBe('Привет из комнаты');
      expect(chat.message.name).toBe('Хост');
      expect(chat.message.color).toBe('#6ff0c4');
      expect(chat.message.self).toBe(false);
      expect(chat.message.id).toBe(sent?.id);
    }
  });

  it('пустой текст не отправляется, ответ с replyTo сохраняется', async () => {
    const { host, guest, guestEvents } = await createPair();
    expect(host.sendChat('   ')).toBeNull();
    await settle(host, guest);
    expect(guestEvents.some((event) => event.type === 'chat')).toBe(false);

    host.sendChat('ответ', 'msg-previous');
    await settle(host, guest);
    const chat = guestEvents.filter((event) => event.type === 'chat').pop();
    if (chat?.type === 'chat') {
      expect(chat.message.replyTo).toBe('msg-previous');
    } else {
      throw new Error('сообщение не дошло');
    }
  });

  it('флуд от одного пира режется лимитом 12 сообщений', async () => {
    const { host, guest, hostEvents, guestChannel } = await createPair();
    // Антифлуд отправителя обходим: бьём сырыми конвертами, как шумный пир.
    for (let index = 0; index < 20; index += 1) {
      guestChannel.send(
        createEnvelope('room-chat', { text: `сообщение ${index}` }, guest.selfUserId, host.code),
      );
    }
    await settle(host, guest);
    const delivered = hostEvents.filter((event) => event.type === 'chat');
    expect(delivered.length).toBe(12);
  });

  it('не обещает текст сверх лимита, и реакции не вытесняют текст', async () => {
    let now = 0;
    const { host, guest, guestEvents } = await createPair('site', undefined, () => now);
    for (let index = 0; index < 16; index += 1) host.sendReaction('🔥');
    for (let index = 0; index < 12; index += 1) {
      now = index * 200;
      expect(host.sendChat(`текст ${index}`)).not.toBeNull();
    }
    now += 200;
    expect(host.sendChat('слишком быстро')).toBeNull();
    await settle(host, guest);
    expect(guestEvents.filter((event) => event.type === 'chat')).toHaveLength(12);
    now = 10_000;
    expect(host.sendChat('после паузы')).not.toBeNull();
    await guest.whenIdle();
    expect(guestEvents.filter((event) => event.type === 'chat')).toHaveLength(13);
  });

  it('обрабатывает повтор сообщения один раз и нормализует входящий текст', async () => {
    const { host, guest, hostEvents, guestChannel } = await createPair();
    const blank = createEnvelope('room-chat', { text: ' \u0007 ' }, guest.selfUserId, host.code);
    guestChannel.send(blank);
    const text = createEnvelope('room-chat', { text: '  кот\r\n\n\nпёс  ' }, guest.selfUserId, host.code);
    guestChannel.send(text);
    guestChannel.send(text);
    await host.whenIdle();
    expect(hostEvents.filter((event) => event.type === 'chat')).toMatchObject([
      { message: { id: text.id, text: 'кот\n\nпёс' } },
    ]);
  });

  it('реакция и typing доходят до собеседника', async () => {
    const { host, guest, guestEvents } = await createPair();
    expect(host.sendReaction('🔥', { x: 0.2, y: 0.8 })).not.toBeNull();
    expect(host.sendReaction('не эмодзи')).toBeNull();
    host.sendTyping(true);
    await settle(host, guest);

    const reaction = guestEvents.find((event) => event.type === 'reaction');
    expect(reaction).toBeDefined();
    if (reaction?.type === 'reaction') {
      expect(reaction.emoji).toBe('🔥');
      expect(reaction.name).toBe('Хост');
      expect(reaction.x).toBeCloseTo(0.2, 5);
    }
    const typing = guestEvents.find((event) => event.type === 'typing');
    if (typing?.type === 'typing') {
      expect(typing.on).toBe(true);
      expect(typing.name).toBe('Хост');
    } else {
      throw new Error('typing не дошёл');
    }
  });

  it('discards reactions delayed in the background and still accepts fresh ones', async () => {
    let now = Date.now();
    const { host, guest, guestChannel, guestEvents } = await createPair('site', undefined, () => now);
    const hostId = host.memberList.find((member) => member.host)!.userId;
    const stale = createEnvelope('reaction', { emoji: '🔥' }, hostId, host.roomMeta.code, { now: now - 10000 });
    guestChannel.onMessage?.(stale, 'peer-host');
    await settle(host, guest);
    expect(guestEvents.filter((event) => event.type === 'reaction')).toHaveLength(0);
    now += 1;
    host.sendReaction('🔥');
    await settle(host, guest);
    expect(guestEvents.filter((event) => event.type === 'reaction')).toHaveLength(1);
    host.stop(); guest.stop();
  });
});

describe('RoomClient: стрим файла хоста (этап 5)', () => {
  function fakeScreenStream(): MediaStream {
    return {
      getVideoTracks: () => [{}],
      getAudioTracks: () => [],
      getTracks: () => [],
    } as unknown as MediaStream;
  }

  it('хост в режиме stream объявляет лимит 3 и принимает только двух зрителей', async () => {
    const code = generateRoomCode(new Uint8Array([5, 5, 5, 5, 5, 5]));
    const hostIdentity = await createIdentity();
    const hostChannel = new FakeChannel('peer-host');
    const host = new RoomClient({
      code,
      role: 'host',
      mode: 'stream',
      identity: hostIdentity,
      profile: profile('Хост'),
      connect: async () => hostChannel,
      onEvent: () => undefined,
      autoTimers: false,
    });
    await host.start();

    const guests: RoomClient[] = [];
    for (let index = 0; index < 3; index += 1) {
      const identity = await createIdentity();
      const channel = new FakeChannel(`peer-guest-${index}`);
      const guest = new RoomClient({
        code,
        role: 'guest',
        mode: 'site',
        identity,
        profile: profile(`Гость ${index}`),
        connect: async () => channel,
        onEvent: () => undefined,
        autoTimers: false,
      });
      await guest.start();
      hostChannel.link(channel);
      guests.push(guest);
    }
    await settle(host, ...guests);

    expect(host.memberList).toHaveLength(3);
    expect(guests[0]?.phase).toBe('joined');
    expect(guests[1]?.phase).toBe('joined');
    expect(guests[2]?.phase).toBe('error');
  });

  it('stream-start/stream-stop доходят зрителю и состояние ведёт хост', async () => {
    const { host, guest, guestEvents } = await createPair('stream');
    expect(guest.playback.src.mode).toBe('stream');

    host.publishStreamStart({
      fileName: 'movie.mp4',
      duration: 120,
      maxViewers: 2,
      capture: 'direct',
    });
    await settle(host, guest);
    const start = guestEvents.find((event) => event.type === 'stream-start');
    expect(start).toBeDefined();
    if (start?.type === 'stream-start') {
      expect(start.info.fileName).toBe('movie.mp4');
      expect(start.info.maxViewers).toBe(2);
    }
    expect(host.streaming).toBe(true);

    // Зритель не может перехватить управление: play/pause публикует только хост.
    guest.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);
    expect(host.playback.by).toBe(host.selfUserId);

    host.publishStreamStop('host-stop');
    await settle(host, guest);
    expect(host.streaming).toBe(false);
    expect(guestEvents.some((event) => event.type === 'stream-stop')).toBe(true);
  });

  it('видеопоток хоста приходит отдельным screen-stream, а не голосом', async () => {
    const { host, guest, hostChannel, guestChannel, guestEvents } = await createPair('stream');
    guestChannel.onPeerStream?.(fakeScreenStream(), hostChannel.selfId, { kind: 'screen' });
    await settle(guest);
    expect(guestEvents.some((event) => event.type === 'screen-stream')).toBe(true);
    expect(guestEvents.some((event) => event.type === 'voice-stream')).toBe(false);
    expect(host.phase).toBe('joined');
  });

  it('видеопоток, пришедший раньше welcome, не теряется', async () => {
    const { guestEvents } = await createPair('stream', (hostChannel, guestChannel) => {
      guestChannel.onPeerStream?.(fakeScreenStream(), hostChannel.selfId, { kind: 'screen' });
    });
    expect(guestEvents.some((event) => event.type === 'screen-stream')).toBe(true);
  });

  it('attachScreen/detachScreen передают поток в транспорт и снимают его', async () => {
    const { host, hostChannel } = await createPair('stream');
    const stream = fakeScreenStream();
    host.attachScreen(stream);
    expect(hostChannel.screenStreams).toContain(stream);

    host.detachScreen();
    expect(hostChannel.removedScreenStreams).toContain(stream);
  });
});

describe('RoomClient: фото и голос', () => {
  it('фото проходит чанками и собирается у получателя', async () => {
    const { host, guest, guestEvents } = await createPair();
    const bytes = new Uint8Array(1000);
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = index % 251;
    }
    const handle = host.sendImage({ bytes, mime: 'image/jpeg', w: 320, h: 240 });
    const result = await handle.done;
    expect(result.ok).toBe(true);
    await settle(host, guest);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await settle(host, guest);

    const image = guestEvents.find((event) => event.type === 'image');
    if (image?.type !== 'image') {
      throw new Error('фото не собралось');
    }
    expect(image.bytes.byteLength).toBe(bytes.byteLength);
    expect(image.mime).toBe('image/jpeg');
    expect(image.name).toBe('Хост');
  });

  it('не отправляет фото участникам, ожидающим допуска', async () => {
    const { host, guest, hostChannel, guestChannel } = await stage6Pair({ hostKnock: true });
    const send = vi.spyOn(hostChannel, 'send');
    const sendBlob = vi.spyOn(hostChannel, 'sendBlob');

    const result = await host.sendImage({ bytes: new Uint8Array([1, 2, 3]), mime: 'image/jpeg', w: 1, h: 1 }).done;
    expect(result.ok).toBe(false);
    expect(guestChannel.received).not.toContainEqual(expect.objectContaining({ t: 'image-start' }));
    expect(send.mock.calls).toHaveLength(0);
    expect(sendBlob.mock.calls).toHaveLength(0);
    await guest.stop();
    await host.stop();
  });

  it('микрофон идёт addStream, mute — setMicMuted без повторного addStream', async () => {
    const { host, hostChannel, guestChannel } = await createPair();
    const track = { kind: 'audio', enabled: true } as unknown as MediaStreamTrack;
    const stream = {
      getAudioTracks: () => [track],
      getTracks: () => [track],
    } as unknown as MediaStream;

    host.attachVoice(stream);
    expect(hostChannel.streamCalls).toEqual([guestChannel.selfId]);
    expect(track.enabled).toBe(true);

    host.setMicMuted(true);
    expect(hostChannel.mutedCalls).toEqual([true]);
    expect(host.micMuted).toBe(true);

    host.setMicMuted(false);
    expect(hostChannel.mutedCalls).toEqual([true, false]);
    // Повторного addStream (renegotiation) нет — только replaceTrack.
    expect(hostChannel.streamCalls).toEqual([guestChannel.selfId]);
  });
});

interface Stage6HostConfig {
  relay?: boolean;
  legacyRelayGuest?: boolean;
  hostAvatarHash?: string;
  hostMode?: RoomMode;
  hostTitle?: string;
  hostLimit?: number;
  hostClosed?: boolean;
  hostKnock?: boolean;
  hostPassword?: string | null;
  banned?: Set<string>;
  now?: () => number;
}

async function stage6Pair(config: Stage6HostConfig = {}): Promise<{
  code: string;
  host: RoomClient;
  guest: RoomClient;
  hostChannel: FakeChannel;
  guestChannel: FakeChannel;
  hostEvents: RoomEvent[];
  guestEvents: RoomEvent[];
  hostIdentity: Awaited<ReturnType<typeof createIdentity>>;
  guestIdentity: Awaited<ReturnType<typeof createIdentity>>;
}> {
  const code = config.relay ? generateRelayRoomCode() : generateRoomCode(new Uint8Array([7, 1, 2, 3, 4, 5]));
  const hostIdentity = await createIdentity();
  const guestIdentity = await createIdentity();
  const hostChannel = config.relay ? new FakeRelayChannel('peer-host') : new FakeChannel('peer-host');
  const guestChannel = config.relay && !config.legacyRelayGuest
    ? new FakeRelayChannel('peer-guest') : new FakeChannel('peer-guest');
  const hostEvents: RoomEvent[] = [];
  const guestEvents: RoomEvent[] = [];

  const host = new RoomClient({
    code,
    role: 'host',
    mode: config.hostMode ?? 'site',
    identity: hostIdentity,
    profile: { ...profile('Хост'), avatarHash: config.hostAvatarHash },
    connect: async () => hostChannel,
    onEvent: (event) => hostEvents.push(event),
    autoTimers: false,
    meta: {
      title: config.hostTitle,
      limit: config.hostLimit,
      closed: config.hostClosed,
      knock: config.hostKnock,
    },
    password: config.hostPassword ?? null,
    now: config.now,
    isBanned: (userId) => config.banned?.has(userId) === true,
  });
  const guest = new RoomClient({
    code,
    role: 'guest',
    mode: 'site',
    identity: guestIdentity,
    profile: profile('Гость'),
    connect: async () => guestChannel,
    onEvent: (event) => guestEvents.push(event),
    autoTimers: false,
    password: config.hostPassword ?? null,
    now: config.now,
  });

  await host.start();
  await guest.start();
  hostChannel.link(guestChannel);
  await settle(host, guest);
  return {
    code,
    host,
    guest,
    hostChannel,
    guestChannel,
    hostEvents,
    guestEvents,
    hostIdentity,
    guestIdentity,
  };
}

async function addStage6Guest(
  host: RoomClient,
  hostChannel: FakeChannel,
  name: string,
): Promise<{
  guest: RoomClient;
  channel: FakeChannel;
  events: RoomEvent[];
}> {
  const identity = await createIdentity();
  const channel = new FakeChannel(`peer-${name}`);
  const events: RoomEvent[] = [];
  const guest = new RoomClient({
    code: host.code,
    role: 'guest',
    mode: 'site',
    identity,
    profile: profile(name),
    connect: async () => channel,
    onEvent: (event) => events.push(event),
    autoTimers: false,
  });
  await guest.start();
  hostChannel.link(channel);
  await settle(host, guest);
  return { guest, channel, events };
}

describe('RoomClient: одно действие сайта на версию состояния', () => {
  const controls = (events: RoomEvent[]) => events.filter(e => e.type === 'command' || e.type === 'correction');

  it.each([
    { order: ['state', 'seek'] }, { order: ['seek', 'state'] },
    { order: ['state'] }, { order: ['seek'] },
  ])(
    'исполняет перемотку один раз при доставке $order', async ({ order }) => {
      const { host, guest, hostChannel, guestEvents } = await createPair('site', undefined, () => 10000);
      host.takeover(SAMPLE);
      await settle(host, guest);
      guest.checkCorrection(SAMPLE);
      guestEvents.length = 0;
      const send = vi.spyOn(hostChannel, 'send').mockImplementation(() => {});
      host.publishAction({ kind: 'seek', t: 42 }, { ...SAMPLE, time: 42 });
      const packets = send.mock.calls.map(([message]) => message as Envelope);
      send.mockRestore();
      expect(packets.map(p => p.t)).toEqual(['state', 'seek']);
      expect(packets[1]?.d).toMatchObject({ t: 42 });
      for (const type of order) hostChannel.send(packets.find(p => p.t === type));
      await settle(host, guest);
      expect(guest.playback).toMatchObject({ t: 42, seq: 2, by: host.selfUserId });
      expect(guestEvents.filter(e => e.type === 'state')).toHaveLength(1);
      expect(controls(guestEvents)).toEqual([
        { type: 'command', from: host.selfUserId, action: { kind: 'seek', t: 42 } },
      ]);
      // До нового замера не исправляем позицию по старому кадру.
      guest.requestResync();
      await settle(host, guest);
      expect(controls(guestEvents)).toHaveLength(1);
    },
  );

  it('не возобновляет показ из-за запоздалой команды play после pause', async () => {
    const { host, guest, hostChannel, guestEvents } = await createPair('site', undefined, () => 10000);
    const send = hostChannel.send.bind(hostChannel);
    let delayed: unknown;
    hostChannel.send = (message, to) => {
      if ((message as Envelope).t === 'play') delayed = message;
      else send(message, to);
    };
    host.publishAction({ kind: 'play' }, SAMPLE);
    host.publishAction({ kind: 'pause' }, { ...SAMPLE, playing: false });
    send(delayed);
    await settle(host, guest);
    expect(controls(guestEvents).map(e => e.action.kind)).toEqual(['play', 'pause']);
    expect(guest.playback).toMatchObject({ playing: false, seq: 2 });
  });

  it('учитывает пару пакетов как одну команду при лимите пять действий за окно', async () => {
    const { host, guest, guestEvents } = await createPair('site', undefined, () => 10000);
    for (let t = 1; t <= 6; t++) host.publishAction({ kind: 'seek', t }, { ...SAMPLE, time: t });
    await settle(host, guest);
    expect(controls(guestEvents).map(e => e.action.t)).toEqual([1, 2, 3, 4, 5]);
  });

  it('поддерживает старые команды без seq и не повторяет уже применённую перемотку на паузе', async () => {
    const { host, guest, hostChannel, guestEvents } = await createPair('site', undefined, () => 10000);
    const paused = { ...SAMPLE, playing: false };
    host.takeover(paused);
    await settle(host, guest);
    guest.confirmSitePause(paused);
    guestEvents.length = 0;
    const send = (type: string, data: unknown, now: number) =>
      hostChannel.send(createEnvelope(type, data, host.selfUserId, host.code, { now }));
    send('state', { ...host.playback, seq: 2, t: 42 }, 11000);
    send('seek', { t: 42 }, 11001);
    send('play', {}, 10999);
    await settle(host, guest);
    expect(controls(guestEvents).map(e => e.action)).toEqual([{ kind: 'seek', t: 42 }]);
    send('state', { ...host.playback, seq: 3, t: 42, playing: true }, 11500);
    send('play', {}, 11501);
    await settle(host, guest);
    expect(controls(guestEvents).map(e => e.action.kind)).toEqual(['seek', 'play']);
  });

  it('оставляет прежний формат для локальных файлов', async () => {
    const { host, guest, guestChannel } = await createPair('local', undefined, () => 10000);
    host.publishAction({ kind: 'seek', t: 42 }, { ...SAMPLE, time: 42 });
    await settle(host, guest);
    const [state, command] = guestChannel.received.slice(-2) as Envelope[];
    expect(state?.d).not.toHaveProperty('action');
    expect(command?.d).toEqual({ t: 42 });
  });
});

describe('RoomClient: скорость и остановка сайта', () => {
  it('возвращает плеер ведущего гостя с 1.25× на 1× без новой команды в комнату', async () => {
    const { host, guest, guestEvents, guestChannel } = await stage6Pair({ now: () => 10000 });
    guest.publishAction({ kind: 'play' }, { ...SAMPLE, rate: 1.25 });
    await settle(host, guest);
    const send = vi.spyOn(guestChannel, 'send');
    guestEvents.length = 0;
    guest.checkCorrection({ ...SAMPLE, rate: 1.25 });
    guest.checkCorrection({ ...SAMPLE, rate: 1.25 });
    guest.checkCorrection(SAMPLE);
    expect(guestEvents.filter(e => e.type === 'correction')).toEqual([
      { type: 'correction', action: { kind: 'rate', rate: 1 } },
    ]);
    expect(send).not.toHaveBeenCalled();
    expect(guest.playback).toMatchObject({ rate: 1, by: guest.selfUserId, seq: 1 });
    expect(host.playback).toMatchObject({ rate: 1, by: guest.selfUserId, seq: 1 });
  });

  it('сохраняет явные 1.25× при навигации и выборе следующей серии', async () => {
    const { host, guest, hostEvents } = await stage6Pair({ now: () => 10000 });
    host.publishAction({ kind: 'rate', rate: 1.25 }, SAMPLE);
    host.publishSiteUrl('https://example.com/1', { ...SAMPLE, rate: 0.95 });
    expect(host.playback.rate).toBe(1.25);
    host.publishSource({ mode: 'site', url: 'https://example.com/2', duration: 0 }, SAMPLE);
    await settle(host, guest);
    host.checkCorrection(SAMPLE);
    expect(hostEvents).toContainEqual({ type: 'correction', action: { kind: 'rate', rate: 1.25 } });
    expect(guest.playback).toMatchObject({ rate: 1.25, src: { url: 'https://example.com/2' } });
  });

  it('учитывает половину времени ответа только при воспроизведении, даже если часы разные', async () => {
    let now = 10000;
    const { host, guest, guestEvents, hostChannel, guestChannel } = await createPair('site', undefined, () => now);
    const send = hostChannel.send.bind(hostChannel);
    hostChannel.send = (message, to) => {
      const packet = message as { ts: number; d: { replyTo?: string } };
      if (packet.d.replyTo) now += 160;
      send({ ...packet, ts: now - 9600 }, to);
    };
    const request = guestChannel.send.bind(guestChannel);
    guestChannel.send = (message, to) => {
      if ((message as { t: string }).t === 'resync') now += 160;
      request(message, to);
    };
    host.publishAction({ kind: 'rate', rate: 1.25 }, SAMPLE);
    await settle(host, guest);
    guest.requestResync();
    await settle(host, guest);
    expect(guestEvents.filter(e => e.type === 'state').at(-1)).toMatchObject({ receivedAt: 10160 });
    guest.checkCorrection({ ...SAMPLE, rate: 1.25, time: 12 });
    expect(guestEvents).toContainEqual({ type: 'correction', action: { kind: 'seek', t: expect.closeTo(12.4, 5) } });
    host.publishAction({ kind: 'pause' }, { ...SAMPLE, playing: false });
    await settle(host, guest);
    expect(guestEvents.filter(e => e.type === 'state').at(-1)).toMatchObject({ receivedAt: now, state: { t: 12 } });
  });

  it('не перематывает синхронный сайт из-за задержки timeupdate', async () => {
    let now = 10000;
    const { host, guest, guestEvents } = await createPair('site', undefined, () => now);
    host.publishAction({ kind: 'play' }, SAMPLE);
    await settle(host, guest);
    guest.checkCorrection(SAMPLE);
    now += 1400;
    guest.requestResync();
    await settle(host, guest);
    now += 1800;
    guest.requestResync();
    await settle(host, guest);
    expect(guestEvents.filter(e => e.type === 'correction')).toEqual([]);
  });

  it('сохраняет выбор скорости при семплировании, паузе и передаче управления', async () => {
    const { host, guest } = await stage6Pair();
    host.publishAction({ kind: 'rate', rate: 1.25 }, { ...SAMPLE, rate: 0.95 });
    await settle(host, guest);
    host.checkCorrection({ ...SAMPLE, rate: 1.05 });
    expect(host.playback.rate).toBe(1.25);
    guest.publishAction({ kind: 'pause' }, { ...SAMPLE, playing: false, rate: 0.95 });
    await settle(host, guest);
    expect(host.playback.rate).toBe(1.25);
    host.takeover({ ...SAMPLE, rate: 1.05 });
    await settle(host, guest);
    expect(guest.playback.rate).toBe(1.25);
    host.publishAction({ kind: 'rate', rate: 1 }, { ...SAMPLE, rate: 1.05 });
    await settle(host, guest);
    expect(guest.playback.rate).toBe(1);
  });

  it('уточняет паузу фактическим кадром хоста и корректирует гостя без нового timeupdate', async () => {
    const { host, guest, guestEvents } = await stage6Pair({ now: () => 10000 });
    const paused = { ...SAMPLE, playing: false, time: 58 };
    host.publishAction({ kind: 'pause' }, paused);
    await settle(host, guest);
    guest.confirmSitePause(paused);
    host.confirmSitePause({ ...paused, time: 58.4 });
    await settle(host, guest);
    expect(guest.playback).toMatchObject({ t: 58.4, seq: 1, by: host.selfUserId });
    expect(guestEvents).toContainEqual({ type: 'correction', action: { kind: 'seek', t: 58.4 } });
    host.publishAction({ kind: 'play' }, SAMPLE);
    host.confirmSitePause(paused);
    expect(host.playback.playing).toBe(true);
  });
});

describe('RoomClient: режим через реле', () => {
  it('после допуска получает подтверждение фото, проверяет аватар и подключает микрофон', async () => {
    const bytes = new Uint8Array(12 * 1024).fill(17);
    const avatarHash = await sha256Hex(bytes);
    const { host, guest, hostChannel, guestChannel, guestEvents } = await stage6Pair({
      relay: true, hostKnock: true, hostAvatarHash: avatarHash,
    });
    const track = { enabled: true } as MediaStreamTrack;
    const mic = { getAudioTracks: () => [track], getVideoTracks: () => [] } as unknown as MediaStream;
    host.attachVoice(mic);
    const wire = vi.spyOn(hostChannel as FakeRelayChannel, 'sendBulk');
    expect((await host.sendImage({ bytes, mime: 'image/jpeg', w: 128, h: 128 },
      { scope: 'avatar', to: guestChannel.selfId }).done).ok).toBe(false);
    guestChannel.onPeerStream?.(mic, hostChannel.selfId, { kind: 'voice' });
    expect(wire).not.toHaveBeenCalled();
    expect(hostChannel.streamCalls).toHaveLength(0);
    expect(guestEvents.some((event) => event.type === 'voice-stream')).toBe(false);

    expect(host.acceptJoin(guest.selfUserId)).toBe(true);
    await settle(host, guest);
    expect(hostChannel.streamCalls).toEqual([guestChannel.selfId]);
    expect(guest.memberList.find((member) => member.userId === host.selfUserId)?.avatarHash).toBe(avatarHash);
    const avatar = host.sendImage({ bytes, mime: 'image/jpeg', w: 128, h: 128 },
      { scope: 'avatar', to: guestChannel.selfId });
    expect((await avatar.done).ok).toBe(true);
    const photo = host.sendImage({ bytes, mime: 'image/jpeg', w: 640, h: 360 });
    expect((await photo.done).ok).toBe(true);
    expect(guestEvents).toContainEqual(expect.objectContaining({
      type: 'image', scope: 'avatar', id: avatar.id, from: host.selfUserId, bytes,
    }));
    expect(guestEvents).toContainEqual(expect.objectContaining({
      type: 'image', scope: 'chat', id: photo.id, from: host.selfUserId, bytes,
    }));
    expect(hostChannel.receivedBlobs).toHaveLength(0);
    expect(guestChannel.receivedBlobs).toHaveLength(0);

    const transfer = wire.mock.calls[0]![0] as Envelope<{ id: string; sha256: string }>;
    // Новый транспортный конверт с тем же фото при потере квитанции не дублируется.
    hostChannel.send({ ...transfer, id: `${transfer.id}-retry` }, guestChannel.selfId);
    // Аватар не может подменить хеш из согласованного профиля.
    hostChannel.send({ ...transfer, id: `${transfer.id}-spoof`, d: { ...transfer.d,
      id: `${transfer.d.id}-spoof`, sha256: '0'.repeat(64) } }, guestChannel.selfId);
    await settle(host, guest);
    expect(guestEvents.filter((event) => event.type === 'image')).toHaveLength(2);
    expect(host.kick(guest.selfUserId)).toBe(true);
    expect((hostChannel as FakeRelayChannel).allowed.has(guestChannel.selfId)).toBe(false);
    expect(hostChannel.removedVoicePeers).toContain(guestChannel.selfId);
    await settle(host, guest);
    expect(guestEvents).toContainEqual(expect.objectContaining({ type: 'kicked', reason: 'kicked' }));
  });

  it('позволяет старому клиенту подключиться, но не отправляет ему несовместимое медиа', async () => {
    const { host, guest, guestChannel, guestEvents } = await stage6Pair({ relay: true, legacyRelayGuest: true });
    expect(guest.phase).toBe('joined');
    const result = await host.sendImage({ bytes: new Uint8Array(120), mime: 'image/jpeg', w: 128, h: 128 }).done;
    expect(result.error).toContain('обновить HeliWatch');
    expect(host.sendChat('совместимый текст')).not.toBeNull();
    await settle(host, guest);
    expect(guestChannel.receivedBlobs).toHaveLength(0);
    expect(guestEvents).toContainEqual(expect.objectContaining({
      type: 'chat', message: expect.objectContaining({ text: 'совместимый текст' }),
    }));
  });

  it('по R-коду использует только реле и направляет данные только допущенным', async () => {
    let now = Date.now();
    const { code, host, guest, hostChannel, guestChannel, guestEvents } = await stage6Pair({
      relay: true, hostKnock: true, now: () => now,
    });
    expect(guest.phase).toBe('waiting');
    expect(host.roomMeta.closed).toBe(true);
    const wire = vi.spyOn(hostChannel, 'send');
    expect(host.updateRoomMeta({ title: 'Релейная', closed: false })).toBe(true);
    expect(host.roomMeta.closed).toBe(true);
    host.publishAction({ kind: 'seek', t: 25 }, { ...SAMPLE, time: 25 });
    expect(host.sendChat('только допущенным')).not.toBeNull();
    expect((await host.sendImage({ bytes: new Uint8Array([1]), mime: 'image/png', w: 1, h: 1 }).done).ok).toBe(false);
    await settle(host, guest);
    expect(wire).not.toHaveBeenCalled();
    expect(guestChannel.received.map((item) => (item as Envelope).t)).not.toContain('state');

    expect(host.acceptJoin(guest.selfUserId)).toBe(true);
    await settle(host, guest);
    expect(guest.phase).toBe('joined');
    expect(guest.playback.t).toBeCloseTo(25, 0);
    expect(guest.roomMeta.title).toBe('Релейная');
    now += 1000;
    host.publishAction({ kind: 'pause' }, { ...SAMPLE, playing: false, time: 25 });
    expect(host.sendChat('после допуска')).not.toBeNull();
    await settle(host, guest);
    expect(guest.playback.playing).toBe(false);
    expect(guestEvents).toContainEqual(expect.objectContaining({
      type: 'chat', message: expect.objectContaining({ text: 'после допуска' }),
    }));
    expect(wire.mock.calls.every(([, to]) => to === guestChannel.selfId)).toBe(true);

    const connect = vi.fn(async (_strategy: string, _id: string) => new FakeChannel('r-peer'));
    const solo = new RoomClient({
      code, role: 'guest', mode: 'site', identity: await createIdentity(),
      profile: profile('Гость'), connect, onEvent: () => undefined, autoTimers: false,
    });
    await solo.start();
    expect(connect).toHaveBeenCalledExactlyOnceWith('relay', code);
    await solo.stop();
  });
});

describe('RoomClient: открытые/закрытые комнаты и пароль (этап 6)', () => {
  it('текст, микрофон и раздача не доступны до принятия; медиа переподключается адресно', async () => {
    const { host, guest, hostChannel, guestChannel, guestEvents } = await stage6Pair({
      hostKnock: true, hostMode: 'stream',
    });
    const track = { kind: 'audio', enabled: true } as MediaStreamTrack;
    const voice = { getAudioTracks: () => [track], getVideoTracks: () => [] } as unknown as MediaStream;
    const screen = { getAudioTracks: () => [], getVideoTracks: () => [{}] } as unknown as MediaStream;
    host.attachVoice(voice);
    host.attachScreen(screen);
    guestChannel.onPeerStream?.(voice, hostChannel.selfId, { kind: 'voice' });
    expect(hostChannel.streamCalls).toEqual([]);
    expect(hostChannel.screenStreams).toEqual([]);
    expect(guestEvents.some((event) => event.type === 'voice-stream')).toBe(false);
    expect(guest.sendChat('до входа')).toBeNull();
    expect(host.sendChat('не для ожидающего')).not.toBeNull();
    expect(guestChannel.received.some((frame) => (frame as Envelope).t === 'room-chat')).toBe(false);

    expect(host.acceptJoin(guest.selfUserId)).toBe(true);
    await settle(host, guest);
    expect(hostChannel.streamCalls).toEqual([guestChannel.selfId]);
    expect(hostChannel.screenStreams).toEqual([screen]);
    expect(guestEvents).toContainEqual({
      type: 'voice-stream', peerId: hostChannel.selfId, userId: host.selfUserId, stream: voice,
    });
    hostChannel.unlink(guestChannel);
    expect(guestEvents).toContainEqual({ type: 'peer-left', peerId: hostChannel.selfId, userId: host.selfUserId });
    hostChannel.link(guestChannel);
    await settle(host, guest);
    expect(hostChannel.streamCalls).toEqual([guestChannel.selfId]);
    expect(host.acceptJoin(guest.selfUserId)).toBe(true);
    await settle(host, guest);
    expect(hostChannel.streamCalls).toEqual([guestChannel.selfId, guestChannel.selfId]);
    host.detachVoice(voice);
    expect(hostChannel.removedVoicePeers).toContain(guestChannel.selfId);
  });

  it('пароль комнаты проверяется при входе, без него — отказ', async () => {
    const { host, hostChannel, guestEvents, hostIdentity } = await stage6Pair({
      hostPassword: 'тайный кот',
      hostTitle: 'С паролем',
    });
    expect(host.selfIsHost).toBe(true);
    expect(host.hostId).toBe(hostIdentity.userId);
    expect(host.roomMeta.title).toBe('С паролем');

    // Гость без пароля: хост отклоняет join.
    const noPasswordIdentity = await createIdentity();
    const noPasswordChannel = new FakeChannel('peer-nopass');
    const noPasswordEvents: RoomEvent[] = [];
    const noPassword = new RoomClient({
      code: host.code,
      role: 'guest',
      mode: 'site',
      identity: noPasswordIdentity,
      profile: profile('Без пароля'),
      connect: async () => noPasswordChannel,
      onEvent: (event) => noPasswordEvents.push(event),
      autoTimers: false,
    });
    await noPassword.start();
    hostChannel.link(noPasswordChannel);
    await settle(host, noPassword);
    expect(noPassword.phase).toBe('error');
    expect(
      noPasswordEvents.some(
        (event) => event.type === 'error' && event.message.includes('Неверный пароль'),
      ),
    ).toBe(true);
    expect(guestEvents.length).toBeGreaterThanOrEqual(0);
  });

  it('«стук»: гость ждёт, хост принимает и отклоняет', async () => {
    const { host, guest, hostChannel, hostEvents, guestEvents } = await stage6Pair({
      hostKnock: true,
    });
    expect(host.memberList).toHaveLength(1);
    expect(guest.phase).not.toBe('joined');
    const request = hostEvents.find((event) => event.type === 'join-request');
    expect(request).toBeDefined();
    let requester = '';
    if (request?.type === 'join-request') {
      requester = request.request.userId;
      expect(request.request.name).toBe('Гость');
    }
    expect(host.joinRequests).toHaveLength(1);

    expect(host.acceptJoin(requester)).toBe(true);
    await settle(host, guest);
    expect(guest.phase).toBe('joined');
    expect(host.memberList).toHaveLength(2);

    // Второй гость: хост отклоняет стук.
    const second = await addStage6Guest(host, hostChannel, 'Гость-2');
    const pending = host.joinRequests[0];
    expect(pending).toBeDefined();
    if (pending) {
      expect(host.denyJoin(pending.userId, 'knock-denied')).toBe(true);
      await settle(host, second.guest);
      expect(second.guest.phase).toBe('error');
      expect(
        second.events.some(
          (event) => event.type === 'error' && event.message.includes('отклонил'),
        ),
      ).toBe(true);
    }
    // У первого гостя welcome обновил состав.
    expect(guestEvents.some((event) => event.type === 'members')).toBe(true);
  });

  it('стук после проверки nonce можно принять позже, а отключённый запрос исчезает', async () => {
    let now = 0;
    const { host, guest, hostChannel, guestChannel, hostEvents } = await stage6Pair({
      hostKnock: true, now: () => now,
    });
    expect(guest.phase).toBe('waiting');
    hostChannel.unlink(guestChannel);
    expect(host.joinRequests).toEqual([]);
    expect(hostEvents).toContainEqual({ type: 'join-cancelled', peerId: guestChannel.selfId, userId: guest.selfUserId });
    expect(host.acceptJoin(guest.selfUserId)).toBe(false);
    hostChannel.link(guestChannel);
    await settle(host, guest);
    now = 61_000;
    expect(host.acceptJoin(guest.selfUserId)).toBe(true);
    await settle(host, guest);
    expect(guest.phase).toBe('joined');
  });

  it('при переполнении ожидающий получает отказ, а не успешное принятие', async () => {
    const { host, guest, hostChannel, hostEvents } = await stage6Pair({ hostKnock: true, hostLimit: 2 });
    const second = await addStage6Guest(host, hostChannel, 'Ожидающий');
    expect(host.joinRequests).toHaveLength(2);
    expect(host.acceptJoin(guest.selfUserId)).toBe(true);
    expect(host.acceptJoin(second.guest.selfUserId)).toBe(false);
    await settle(host, guest, second.guest);
    expect(second.guest.phase).toBe('error');
    expect(host.joinRequests).toEqual([]);
    expect(hostEvents).toContainEqual(expect.objectContaining({
      type: 'join-decision', userId: second.guest.selfUserId, accepted: false, reason: 'room-full',
    }));
    expect(hostChannel.peers.has(second.channel.selfId)).toBe(false);
  });

  it('поздний отказ входа не закрывает принятого гостя и не меняет фазу хоста', async () => {
    const { code, host, guest, hostChannel, guestChannel } = await stage6Pair();
    hostChannel.send(createEnvelope('join-deny', { reason: 'nonce-replayed' }, host.selfUserId, code));
    guestChannel.send(createEnvelope('join-deny', { reason: 'room-full' }, guest.selfUserId, code));
    await Promise.all([host.whenIdle(), guest.whenIdle()]);
    expect(host.phase).toBe('joined');
    expect(guest.phase).toBe('joined');
  });

  it('лимит комнаты: третий гость не входит, если лимит 2', async () => {
    const { host, guest, hostChannel } = await stage6Pair({ hostLimit: 2 });
    expect(host.memberList).toHaveLength(2);
    expect(guest.phase).toBe('joined');

    const extra = await addStage6Guest(host, hostChannel, 'Лишний');
    expect(extra.guest.phase).toBe('error');
    expect(
      extra.events.some(
        (event) => event.type === 'error' && event.message.includes('нет свободных мест'),
      ),
    ).toBe(true);
  });

  it('бан-лист хоста не пускает забаненного гостя', async () => {
    const first = await stage6Pair();
    const bannedId = first.guest.selfUserId;

    // Тот же человек (тот же ключ) пробует зайти снова, а хост его помнит.
    const hostChannel = new FakeChannel('peer-host-2');
    const guestChannel = new FakeChannel('peer-guest-2');
    const guestEvents: RoomEvent[] = [];
    const bannedHost = new RoomClient({
      code: first.code,
      role: 'host',
      mode: 'site',
      identity: first.hostIdentity,
      profile: profile('Хост'),
      connect: async () => hostChannel,
      onEvent: () => undefined,
      autoTimers: false,
      isBanned: (userId) => userId === bannedId,
    });
    const returning = new RoomClient({
      code: first.code,
      role: 'guest',
      mode: 'site',
      identity: first.guestIdentity,
      profile: profile('Забаненный'),
      connect: async () => guestChannel,
      onEvent: (event) => guestEvents.push(event),
      autoTimers: false,
    });
    await bannedHost.start();
    await returning.start();
    hostChannel.link(guestChannel);
    await settle(bannedHost, returning);

    expect(returning.phase).toBe('error');
    expect(
      guestEvents.some(
        (event) => event.type === 'error' && event.message.includes('заблокировал'),
      ),
    ).toBe(true);
    expect(bannedHost.memberList).toHaveLength(1);
  });

  it('кик убирает участника и сообщает ему причину', async () => {
    const { host, guest, hostEvents, guestEvents } = await stage6Pair();
    const kicked = host.kick(guest.selfUserId, 'шум');
    expect(kicked).toBe(true);
    await settle(host, guest);
    expect(host.memberList).toHaveLength(1);
    expect(
      hostEvents.some((event) => event.type === 'moderation' && event.action === 'kick'),
    ).toBe(true);
    expect(
      guestEvents.some((event) => event.type === 'kicked' && event.reason === 'kicked'),
    ).toBe(true);
    expect(guest.phase).toBe('closed');
  });

  it('бан закрывает комнату для цели и попадает в события', async () => {
    const { host, guest, guestEvents } = await stage6Pair();
    const until = Date.now() + 1000;
    expect(host.ban(guest.selfUserId, 'спам', until)).toBe(true);
    await settle(host, guest);
    const banned = guestEvents.find((event) => event.type === 'kicked');
    if (banned?.type !== 'kicked') {
      throw new Error('бан не дошёл');
    }
    expect(banned.reason).toBe('banned');
    expect(banned.until).toBe(until);
    expect(guest.phase).toBe('closed');
  });

  it('mute-request доходит до цели, остальные его не видят', async () => {
    const { host, guest, guestEvents } = await stage6Pair();
    expect(host.requestMute(guest.selfUserId)).toBe(true);
    await settle(host, guest);
    expect(
      guestEvents.some((event) => event.type === 'mute-request' && event.name === 'Хост'),
    ).toBe(true);
  });

  it('передача хоста: гость становится хостом с новой эпохой', async () => {
    const { host, guest, hostEvents, guestEvents } = await stage6Pair();
    const epochBefore = guest.epoch;
    expect(host.transferHost(guest.selfUserId)).toBe(true);
    await settle(host, guest);

    expect(guest.selfIsHost).toBe(true);
    expect(guest.hostId).toBe(guest.selfUserId);
    expect(guest.epoch).toBeGreaterThan(epochBefore);
    expect(host.selfIsHost).toBe(false);
    expect(host.hostId).toBe(guest.selfUserId);
    expect(
      hostEvents.some((event) => event.type === 'host-changed' && !event.self),
    ).toBe(true);
    expect(
      guestEvents.some((event) => event.type === 'host-changed' && event.self),
    ).toBe(true);
  });

  it('уход хоста в режиме A: преемник продолжает комнату, эпоха растёт', async () => {
    const pair = await stage6Pair();
    const epoch = pair.guest.epoch;
    await pair.host.stop('host-left');
    await settle(pair.guest);
    expect(pair.guest.phase).toBe('joined');
    expect(pair.guest.selfIsHost).toBe(true);
    expect(pair.guest.hostId).toBe(pair.guest.selfUserId);
    expect(pair.guest.epoch).toBe(epoch + 1);
    expect(pair.guest.memberList).toHaveLength(1);
  });

  it('уход хоста в режиме B закрывает комнату: миграции нет', async () => {
    const pair = await stage6Pair({ hostMode: 'stream' });
    await pair.host.stop('host-left');
    await settle(pair.guest);
    expect(pair.guest.phase).toBe('closed');
    expect(pair.guest.selfIsHost).toBe(false);
  });

  it('room-meta от хоста меняет название и лимит у гостя', async () => {
    const { host, guest, guestEvents } = await stage6Pair();
    expect(host.updateRoomMeta({ title: 'Кино на двоих', limit: 6, closed: false })).toBe(
      true,
    );
    await settle(host, guest);
    expect(guest.roomMeta.title).toBe('Кино на двоих');
    expect(guest.roomMeta.limit).toBe(6);
    expect(guestEvents.some((event) => event.type === 'meta')).toBe(true);
  });

  it('гость не может менять настройки, кикать и передавать хост', async () => {
    const { host, guest, hostEvents } = await stage6Pair();
    expect(guest.updateRoomMeta({ title: 'Взлом' })).toBe(false);
    expect(guest.kick(host.selfUserId)).toBe(false);
    expect(guest.transferHost(host.selfUserId)).toBe(false);
    await settle(host, guest);
    expect(host.roomMeta.title).not.toBe('Взлом');
    expect(hostEvents.some((event) => event.type === 'moderation')).toBe(false);
  });

  it('гость-гость: состояние принимается после поручительства хоста', async () => {
    const { host, guest, hostChannel, guestChannel } = await stage6Pair({ now: () => 10000 });
    const second = await addStage6Guest(host, hostChannel, 'Гость-2');
    // trystero поднимает mesh: гости соединены друг с другом напрямую.
    guestChannel.link(second.channel);
    await settle(host, guest, second.guest);

    guest.takeover({ playing: true, time: 7, rate: 1, duration: 100 });
    await settle(host, guest, second.guest);
    expect(second.guest.playback.by).toBe(guest.selfUserId);
    expect(second.guest.playback.t).toBe(7);
  });

  it('поздний гость получает welcome с чужим driver и всё равно входит', async () => {
    const { host, guest, hostChannel, guestChannel } = await stage6Pair();
    const second = await addStage6Guest(host, hostChannel, 'Гость-2');
    guestChannel.link(second.channel);
    await settle(host, guest, second.guest);

    guest.publishAction({ kind: 'seek', t: 42 }, { ...SAMPLE, playing: false, time: 42 });
    await settle(host, guest, second.guest);
    expect(host.playback.by).toBe(guest.selfUserId);

    const third = await addStage6Guest(host, hostChannel, 'Гость-3');
    expect(third.guest.phase).toBe('joined');
    expect(third.guest.playback.by).toBe(guest.selfUserId);
    expect(third.guest.playback.t).toBe(42);
  });

  it('миграция при трёх участниках выбирает одного хоста по userId', async () => {
    const { host, guest, hostChannel, guestChannel } = await stage6Pair();
    const second = await addStage6Guest(host, hostChannel, 'Гость-2');
    guestChannel.link(second.channel);
    await settle(host, guest, second.guest);

    await host.stop('host-left');
    await settle(guest, second.guest);

    const expected = [guest.selfUserId, second.guest.selfUserId].sort()[0];
    expect(guest.hostId).toBe(expected);
    expect(second.guest.hostId).toBe(expected);
    expect(guest.selfIsHost).toBe(guest.selfUserId === expected);
    expect(second.guest.selfIsHost).toBe(second.guest.selfUserId === expected);
    expect(guest.memberList.map((member) => member.userId).sort()).toEqual(
      [guest.selfUserId, second.guest.selfUserId].sort(),
    );
  });
});

describe('RoomClient: очередь видео (этап 8)', () => {
  it('shares the host iframe choice with guests without letting guests replace it', async () => {
    const { host, guest } = await createPair();
    const player = [{ url: 'https://farmer.stravers.live/', index: 0 }];

    expect(host.publishSitePlayer(player)).toBe(true);
    await settle(host, guest);
    expect(guest.playback.src.player).toEqual(player);
    expect(host.publishSitePlayer(player)).toBe(true);

    expect(guest.publishSitePlayer([{ url: 'https://other.example/embed', index: 0 }])).toBe(false);
    await settle(host, guest);
    expect(guest.playback.src.player).toEqual(player);
    await Promise.all([host.stop(), guest.stop()]);
  });

  it('распространяет качество хоста, сохраняет при перемотке и входе, сбрасывает при смене видео', async () => {
    const { host, guest, hostChannel, guestChannel } = await createPair();
    host.publishAction({ kind: 'pause' }, { ...SAMPLE, playing: false });
    expect(host.publishSiteQuality(720)).toBe(true);
    await settle(host, guest);
    expect(guest.playback.src.quality).toBe(720);
    expect(guest.playback).toMatchObject({ playing: false, t: 12, rate: 1 });
    expect(guest.publishSiteQuality(1080)).toBe(false);
    guest.publishAction({ kind: 'seek', t: 42 }, { ...SAMPLE, playing: false, time: 42 });
    await settle(host, guest);
    expect(host.playback.src.quality).toBe(720);
    const late = await addStage6Guest(host, hostChannel, 'Поздний');
    guestChannel.link(late.channel);
    await settle(host, guest, late.guest);
    expect(late.guest.playback.src.quality).toBe(720);
    host.publishSiteQuality('auto');
    await settle(host, guest, late.guest);
    expect([host, guest, late.guest].map((client) => client.playback.src.quality)).toEqual(['auto', 'auto', 'auto']);
    host.publishSiteUrl('https://example.com/new-video');
    await settle(host, guest, late.guest);
    expect([host, guest, late.guest].map((client) => client.playback.src.quality)).toEqual([undefined, undefined, undefined]);
    await Promise.all([host.stop(), guest.stop(), late.guest.stop()]);
  });

  it('отклоняет поддельное качество гостя и не принимает некорректные значения', async () => {
    const { host, guest, guestChannel } = await createPair();
    host.publishSiteQuality(720);
    await settle(host, guest);
    guestChannel.send(createEnvelope('state',
      { ...guest.playback, seq: guest.playback.seq + 1, by: guest.selfUserId,
        src: { ...guest.playback.src, quality: 1080 } }, guest.selfUserId, host.code));
    await settle(host, guest);
    expect(host.playback.src.quality).toBe(720);
    expect(host.publishSiteQuality(Number.NaN)).toBe(false);
    expect(host.publishSiteQuality(-1)).toBe(false);
    expect(host.publishSiteQuality(99999)).toBe(false);
    await Promise.all([host.stop(), guest.stop()]);
  });

  it('хост публикует очередь, гость видит её и не может менять', async () => {
    const { host, guest, hostEvents, guestEvents } = await createPair();
    host.publishQueue(
      [
        { url: 'https://youtu.be/a', title: 'Первый' },
        { url: 'https://youtu.be/b', title: 'Второй' },
      ],
      1,
    );
    await settle(host, guest);

    const received = guestEvents.filter((event) => event.type === 'queue');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      type: 'queue',
      index: 1,
      items: [
        { url: 'https://youtu.be/a', title: 'Первый' },
        { url: 'https://youtu.be/b', title: 'Второй' },
      ],
    });

    // Гость не хост: его очередь не должна приниматься ни хостом, ни им самим.
    guest.publishQueue([{ url: 'https://youtu.be/c', title: 'Третий' }], 0);
    await settle(host, guest);
    expect(guestEvents.filter((event) => event.type === 'queue')).toHaveLength(1);
    expect(hostEvents.filter((event) => event.type === 'queue')).toEqual(received);
  });
});
