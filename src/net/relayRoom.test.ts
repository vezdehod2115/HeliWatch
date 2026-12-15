import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event as NostrEvent } from 'nostr-tools/pure';
import { v2 as nip44 } from 'nostr-tools/nip44';
import type { Channel } from './transport';
import { connectRelayRoom } from './relayRoom';

const voice = vi.hoisted(() => ({
  captures: [] as Array<{ send: (data: Uint8Array) => void; reset: () => void; close: () => void }>,
  players: [] as Array<{ stream: MediaStream; push: (block: Uint8Array) => void; close: () => void }>,
}));
vi.mock('../media/relayVoice', () => ({
  RELAY_VOICE_BYTES: 1284,
  isRelayVoiceBlock: (block: Uint8Array) => block.length === 1284,
  startRelayVoiceCapture: (_stream: MediaStream, send: (data: Uint8Array) => void) => {
    const capture = { send, reset: vi.fn(), close: vi.fn() };
    voice.captures.push(capture);
    return capture;
  },
  createRelayVoicePlayback: () => {
    const player = { stream: {} as MediaStream, push: vi.fn(), close: vi.fn() };
    voice.players.push(player);
    return player;
  },
}));

const ROOM = 'de246a52f03ba34f-passsuffix';
const RELAYS = ['wss://relay-a.test', 'wss://relay-b.test'];
const FIXED_TIME = new Date('2026-01-01T00:00:00Z');
const KIND = 20_001;

type Filter = { kinds: number[]; '#t': string[]; since: number; limit: number };
type Publication = { socket: LocalSocket; event: NostrEvent; wire: string };

class LocalSocket {
  readyState = 0;
  bufferedAmount = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((msg: { data: string }) => void) | null = null;
  request: { id: string; filter: Filter } | undefined;
  readonly wires: string[] = [];

  constructor(readonly url: string, private readonly network: LocalNetwork) {
    network.add(this);
    queueMicrotask(() => {
      if (this.readyState === 0) {
        this.readyState = 1;
        this.onopen?.();
      }
    });
  }

  send(wire: string): void {
    if (this.readyState !== 1) throw new Error('Socket is closed');
    this.wires.push(wire);
    const [type, value, filter] = JSON.parse(wire);
    if (type === 'REQ') {
      this.request = { id: value, filter };
      if (this.network.eose) queueMicrotask(() => this.deliver(['EOSE', value]));
    } else if (type === 'EVENT') {
      this.network.publish({ socket: this, event: value, wire });
    } else if (type === 'CLOSE') {
      this.request = undefined;
    }
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.();
  }

  deliver(value: unknown): void { this.onmessage?.({ data: JSON.stringify(value) }); }

  inject(event: NostrEvent): void { this.deliver(['EVENT', this.request?.id, event]); }
}

class LocalNetwork {
  readonly sockets: LocalSocket[] = [];
  readonly publications: Publication[] = [];
  eose = true;
  forwards: (publication: Publication, target: LocalSocket) => boolean = () => true;
  accepts: (publication: Publication) => boolean = () => true;
  private waiting: Array<{ count: number; resolve: () => void }> = [];

  constructor() {
    const network = this;
    vi.stubGlobal('WebSocket', class extends LocalSocket {
      constructor(url: string) { super(url, network); }
    });
  }

  add(socket: LocalSocket): void {
    this.sockets.push(socket);
    this.waiting = this.waiting.filter(({ count, resolve }) => {
      if (this.sockets.length < count) return true;
      resolve();
      return false;
    });
  }

  async opened(count: number): Promise<void> {
    if (this.sockets.length < count) await new Promise<void>((resolve) => this.waiting.push({ count, resolve }));
    await settle();
  }

  publish(publication: Publication): void {
    this.publications.push(publication);
    const { socket, event } = publication;
    const accepted = this.accepts(publication);
    queueMicrotask(() => socket.deliver(['OK', event.id, accepted, accepted ? '' : 'rate-limited']));
    if (!accepted) return;
    const targets = this.sockets.filter((target) => {
      const filter = target.request?.filter;
      return target !== socket && target.readyState === 1 && target.url === socket.url && filter &&
        filter.kinds.includes(event.kind) && event.created_at >= filter.since &&
        event.tags.some(([name, value]) => name === 't' && value && filter['#t'].includes(value)) &&
        this.forwards(publication, target);
    });
    for (const target of targets) queueMicrotask(() => target.inject(event));
  }

  data(): Publication[] { return this.publications.filter(({ event }) => event.tags.length === 2); }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

async function roomSecrets(roomId = ROOM): Promise<{ tag: string; presenceKey: Uint8Array }> {
  const derive = async (purpose: string) => new Uint8Array(await crypto.subtle.digest('SHA-256',
    new TextEncoder().encode(`heliwatch/relay-room/v1/${purpose}\0${roomId}`)));
  const [tagBytes, presenceKey] = await Promise.all([derive('tag'), derive('presence')]);
  return { tag: Array.from(tagBytes, (byte) => byte.toString(16).padStart(2, '0')).join(''), presenceKey };
}

function event(secret: Uint8Array, tags: string[][], content: string, at = Date.now()): NostrEvent {
  return finalizeEvent({ kind: KIND, created_at: Math.floor(at / 1_000), tags, content }, secret);
}

function presence(secret: Uint8Array, tag: string, key: Uint8Array, at = Date.now(), flag = '+'): NostrEvent {
  return event(secret, [['t', tag]], nip44.encrypt(`${flag}${getPublicKey(secret)}${at}`, key), at);
}

function makeData(secret: Uint8Array, tag: string, to: string, value: unknown, at = Date.now()): NostrEvent {
  return event(secret, [['t', tag], ['p', to]], nip44.encrypt(`D${JSON.stringify(value)}`, nip44.utils.getConversationKey(secret, to)), at);
}

let network: LocalNetwork;
const channels: Channel[] = [];

async function connect(relayUrls = RELAYS, roomId = ROOM): Promise<Channel> {
  const channel = await connectRelayRoom(roomId, { relayUrls });
  channels.push(channel);
  await settle();
  return channel;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(FIXED_TIME);
  voice.captures.length = voice.players.length = 0;
  network = new LocalNetwork();
});

afterEach(() => {
  for (const channel of channels.splice(0)) channel.leave();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('релейная комната: живые Nostr-подписки и адресный DATA', () => {
  it('prioritizes playback over queued chat and expires reactions while the socket is blocked', async () => {
    const a = await connect([RELAYS[0]!]);
    const b = await connect([RELAYS[0]!]);
    const receive = vi.fn();
    b.onMessage = receive;
    const socket = network.sockets[0]!;
    socket.bufferedAmount = 1e9;
    for (let i = 0; i < 12; i++) a.send({ t: 'reaction', d: { emoji: '🔥' } }, b.selfId);
    a.send({ t: 'room-chat', d: { text: 'queued' } }, b.selfId);
    a.send({ t: 'pause', d: {} }, b.selfId);
    await vi.advanceTimersByTimeAsync(2000);
    socket.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(500);
    expect(receive.mock.calls.map(([message]) => message.t)).toEqual(['pause', 'room-chat']);
  });
  it('считает EOSE/валидную доставку, а не OPEN, и повторяет join до начала доставки', async () => {
    network.eose = false;
    const { tag, presenceKey } = await roomSecrets();
    const finished = vi.fn();
    const pending = connect([RELAYS[0]!]).then((channel) => { finished(); return channel; });
    await network.opened(1);
    const socket = network.sockets[0]!;
    expect(socket.request?.filter).toMatchObject({ kinds: [KIND], '#t': [tag], limit: 0 });
    expect(socket.wires).toHaveLength(1);
    socket.deliver(['EOSE', 'other-subscription']);
    socket.inject(presence(generateSecretKey(), tag, generateSecretKey()));
    await settle();
    expect(finished).not.toHaveBeenCalled();

    const peer = generateSecretKey();
    const peerId = getPublicKey(peer);
    socket.inject(presence(peer, tag, presenceKey));
    const localId = network.publications[0]!.event.pubkey;
    socket.inject(makeData(peer, tag, localId, { command: 'hello', from: 'app-identity' }));
    const channel = await pending;
    const history: unknown[] = [];
    channel.onMessage = (value, from) => history.push(['message', from, value]);
    channel.onPeerJoin = (id) => history.push(['join', id]);
    expect(channel.strategy).toBe('relay');
    expect(channel.selfId).toMatch(/^[a-f0-9]{64}$/);
    expect(channel.relayCount()).toBe(1);
    expect(channel.knownPeers()).toEqual([peerId]);
    await settle();
    expect(history).toEqual([
      ['join', peerId],
      ['message', peerId, { command: 'hello', from: 'app-identity' }],
    ]);
  });

  it('обнаруживает соседей сразу, шифрует для конкретного адресата и дедуплицирует разные реле', async () => {
    const a = await connect();
    const b = await connect();
    const waiting = await connect();
    const otherRoom = await connect(RELAYS, 'de246a52f03ba34f-otherpass');
    expect(a.relayCount()).toBe(2);
    expect(a.knownPeers().sort()).toEqual([b.selfId, waiting.selfId].sort());
    expect(otherRoom.knownPeers()).toEqual([]);
    const onAccepted = vi.fn();
    const onWaiting = vi.fn();
    b.onMessage = onAccepted;
    waiting.onMessage = onWaiting;

    const chat = { t: 'chat', d: { text: 'только адресату' } };
    a.send(chat, b.selfId);
    a.send(chat); // An accidental application broadcast must fail closed.
    a.send(chat, getPublicKey(generateSecretKey()));
    a.sendBlob(new Uint8Array([1, 2, 3]).buffer, b.selfId);
    await settle();

    expect(onAccepted).toHaveBeenCalledExactlyOnceWith(chat, a.selfId);
    expect(onWaiting).not.toHaveBeenCalled();
    const { tag, presenceKey } = await roomSecrets();
    const publications = network.data();
    expect(publications).toHaveLength(2);
    const signed = publications[0]!.event;
    expect(publications[1]!.event.id).toBe(signed.id);
    expect(signed.kind).toBe(KIND);
    expect(signed.tags).toEqual([['t', tag], ['p', b.selfId]]);
    expect(verifyEvent(JSON.parse(JSON.stringify(signed)))).toBe(true);
    expect(() => nip44.decrypt(signed.content, presenceKey)).toThrow();
    expect(() => nip44.decrypt(signed.content, nip44.utils.getConversationKey(generateSecretKey(), a.selfId))).toThrow();
  });

  it('не доставляет DATA до проверки presence, не доверяет чужому from и не пускает подделки', async () => {
    const { tag, presenceKey } = await roomSecrets();
    const channel = await connect([RELAYS[0]!]);
    const socket = network.sockets[0]!;
    const joined = vi.fn();
    const received = vi.fn();
    channel.onPeerJoin = joined;
    channel.onMessage = received;
    const peer = generateSecretKey();
    const peerId = getPublicKey(peer);
    const unknown = generateSecretKey();
    const attackerId = getPublicKey(unknown);
    const them = presence(peer, tag, presenceKey);
    const value = { t: 'state', from: attackerId, value: 42 };
    const data = makeData(peer, tag, channel.selfId, value);

    socket.inject(event(unknown, [['t', tag]], them.content)); // Re-signed captured room proof.
    socket.inject({ ...them, sig: '0'.repeat(128) });
    socket.inject(makeData(unknown, tag, channel.selfId, { t: 'ghost' }));
    socket.inject(data); // Valid ECDH DATA can overtake its sender's room proof.
    await settle();
    expect(joined).not.toHaveBeenCalled();
    expect(received).not.toHaveBeenCalled();
    expect(channel.knownPeers()).toEqual([]);

    socket.inject(them);
    socket.inject(data);
    const signed = makeData(peer, tag, channel.selfId, { t: 'invalid' });
    socket.inject({ ...signed, content: data.content }); // Id/signature don't bind modified ciphertext.
    socket.inject(makeData(peer, '2'.repeat(64), channel.selfId, value));
    socket.inject(makeData(peer, tag, attackerId, value));
    socket.inject(event(peer, [['t', tag], ['p', channel.selfId], ['p', attackerId]], data.content));
    socket.inject(event(peer, [['t', tag], ['p', channel.selfId]], nip44.encrypt(`D${JSON.stringify(value)}`, presenceKey)));
    socket.inject(makeData(peer, tag, channel.selfId, value, Date.now() - 26_000));
    socket.inject(makeData(peer, tag, channel.selfId, value, Date.now() + 11_000));
    await settle();
    expect(joined).toHaveBeenCalledExactlyOnceWith(peerId);
    expect(received).toHaveBeenCalledExactlyOnceWith(value, peerId);
    expect(joined.mock.invocationCallOrder[0]).toBeLessThan(received.mock.invocationCallOrder[0]!);
  });

  it('разбивает welcome/очередь на небольшие UTF-8 кадры, ограничивает темп и собирает их не по порядку', async () => {
    const a = await connect();
    const b = await connect();
    const received = vi.fn();
    b.onMessage = received;
    network.forwards = ({ event }) => event.tags.length === 1; // Control delivery order below.
    const welcome = { t: 'welcome', d: { url: 'https://site.test/a', members: ['Хост', 'Гость'],
      state: { paused: true, time: 20 }, description: 'Я\ufeff🧩'.repeat(400) } };
    const queue = { t: 'queue', d: { index: 2, items: Array.from({ length: 50 }, (_, i) => ({
      url: `https://site.test/video/${i}?params=${'a'.repeat(600)}`,
      title: `Серия ${i} 🌈`,
    })) } };
    a.send(welcome, b.selfId);
    a.send(queue, b.selfId);
    expect(network.data().length).toBeLessThanOrEqual(8);
    await vi.advanceTimersByTimeAsync(2_000);
    const frames = network.data();
    expect(frames.length).toBeGreaterThan(12);
    expect(frames.every(({ wire }) => wire.length <= 4_096)).toBe(true);
    expect(new Set(frames.map(({ event: e }) => e.id)).size).toBe(frames.length); // No big-message fanout.
    a.send({ t: 'oversized', d: 'x'.repeat(65_536) }, b.selfId);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(network.data()).toHaveLength(frames.length);

    const [, , liveA, liveB] = network.sockets;
    for (const [i, { event: frame }] of [...frames].reverse().entries()) {
      (i % 2 === 0 ? liveA : liveB)!.inject(frame);
      (i % 2 === 0 ? liveB : liveA)!.inject(frame);
    }
    await settle();
    expect(received.mock.calls).toEqual([[queue, a.selfId], [welcome, a.selfId]]);
  });

  it('шифрует фото только для допущенного пира и не задерживает небольшой чат', async () => {
    const a = await connect();
    const b = await connect([RELAYS[1]!]);
    const waiting = await connect([RELAYS[1]!]);
    const received = vi.fn();
    const notAdmitted = vi.fn();
    b.onMessage = received;
    waiting.onMessage = notAdmitted;
    const image = { t: 'relay-image', d: 'a'.repeat(60_000) };
    expect(a.sendBulk?.(image, waiting.selfId, () => true)).toBe(false);
    a.setRelayMediaPeer?.(b.selfId, true);
    b.setRelayMediaPeer?.(a.selfId, true);
    expect(a.sendBulk?.(image, b.selfId, () => true)).toBe(true);
    const chat = { t: 'room-chat', d: 'пока идёт фото' };
    a.send(chat, b.selfId);
    await settle();
    expect(received).toHaveBeenCalledExactlyOnceWith(chat, a.selfId);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(received.mock.calls).toEqual([[chat, a.selfId], [image, a.selfId]]);
    expect(notAdmitted).not.toHaveBeenCalled();
    expect(network.data().filter(({ event }) => event.tags[1]?.[1] === b.selfId)
      .every(({ wire }) => wire.length <= 4_096)).toBe(true);

    const old = network.data().length;
    expect(a.sendBulk?.(image, b.selfId, () => true)).toBe(true);
    a.setRelayMediaPeer?.(b.selfId, false);
    const sent = network.data().length;
    expect(sent - old).toBeLessThan(10);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(network.data()).toHaveLength(sent);
    expect(received).toHaveBeenCalledTimes(2);
  });

  it('доставляет крупное фото пяти участникам за один проход, сохраняя приоритет чата', async () => {
    const a = await connect([RELAYS[0]!]);
    const peers = await Promise.all(Array.from({ length: 5 }, () => connect([RELAYS[0]!])));
    await vi.advanceTimersByTimeAsync(15_500);
    const listeners = peers.map((peer) => {
      a.setRelayMediaPeer?.(peer.selfId, true);
      peer.setRelayMediaPeer?.(a.selfId, true);
      const listener = vi.fn();
      peer.onMessage = listener;
      return listener;
    });
    const photo = { t: 'relay-image', d: 'a'.repeat(60_000) };
    for (const peer of peers) expect(a.sendBulk?.(photo, peer.selfId, () => true)).toBe(true);
    const chat = { t: 'room-chat', d: 'фото отправляется' };
    a.send(chat, peers[0]!.selfId);
    await settle();
    expect(listeners[0]).toHaveBeenCalledExactlyOnceWith(chat, a.selfId);
    await vi.advanceTimersByTimeAsync(9_000);
    for (const listener of listeners) expect(listener).toHaveBeenCalledWith(photo, a.selfId);
  });

  it.each(['silent', 'reject'] as const)('доставляет фото по запасному реле при сбое основного (%s) без ожидания 21 с', async (failure) => {
    const a = await connect(), b = await connect();
    await vi.advanceTimersByTimeAsync(15_500);
    a.setRelayMediaPeer?.(b.selfId, true);
    b.setRelayMediaPeer?.(a.selfId, true);
    const received = vi.fn();
    b.onMessage = received;
    const primary = ({ socket, event }: Publication) => socket.url === RELAYS[0] && event.tags[1]?.[0] === 'p';
    if (failure === 'silent') network.forwards = (publication) => !primary(publication);
    else network.accepts = (publication) => !primary(publication);
    const photo = { t: 'relay-image', d: 'a'.repeat(60_000) };
    expect(a.sendBulk?.(photo, b.selfId, () => true)).toBe(true);
    const chat = { t: 'chat', text: 'сразу' };
    a.send(chat, b.selfId);
    await settle();
    expect(received).toHaveBeenCalledWith(chat, a.selfId);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(received.mock.calls.filter(([value]) => value.t === 'relay-image')).toEqual([[photo, a.selfId]]);
  });

  it('передаёт один голосовой пакет на реле и сменой ключа исключает удалённого слушателя', async () => {
    const a = await connect([RELAYS[0]!]);
    const b = await connect([RELAYS[0]!]);
    const c = await connect([RELAYS[0]!]);
    const waiting = await connect([RELAYS[0]!]);
    // Presence replies are coalesced when several clients connect in the same tick.
    await vi.advanceTimersByTimeAsync(15_500);
    const denied = vi.fn();
    waiting.onPeerStream = denied;
    for (const peer of [b, c]) {
      a.setRelayMediaPeer?.(peer.selfId, true);
      peer.setRelayMediaPeer?.(a.selfId, true);
    }
    const track = { enabled: true, muted: false, readyState: 'live' } as MediaStreamTrack;
    const mic = { getAudioTracks: () => [track] } as unknown as MediaStream;
    a.addVoiceStream?.(mic, waiting.selfId);
    expect(voice.captures).toHaveLength(0);
    a.addVoiceStream?.(mic, b.selfId);
    a.addVoiceStream?.(mic, c.selfId);
    expect(voice.captures).toHaveLength(1);
    const capture = voice.captures[0]!;
    const first = new Uint8Array(1284).fill(1);
    const later = new Uint8Array(1284).fill(2);
    const bStream = vi.fn();
    const cStream = vi.fn();
    const end = vi.fn();
    b.onPeerStream = bStream;
    b.onPeerVoiceEnd = end;
    c.onPeerStream = cStream;
    await vi.advanceTimersByTimeAsync(500);
    capture.send(first);
    await settle();
    expect(voice.players).toHaveLength(2);
    const bPlayer = voice.players.find((p) => p.stream === bStream.mock.calls[0]?.[0])!;
    const cPlayer = voice.players.find((p) => p.stream === cStream.mock.calls[0]?.[0])!;
    expect(bPlayer.push).toHaveBeenCalledExactlyOnceWith(first);
    expect(cPlayer.push).toHaveBeenCalledExactlyOnceWith(first);
    expect(denied).not.toHaveBeenCalled();
    const audio = () => network.data().filter(({ event }) => event.tags[1]?.[0] === 'v');
    expect(audio()).toHaveLength(1);
    const previouslySent = audio()[0]!.event;
    expect(() => nip44.decrypt(previouslySent.content.slice(9), generateSecretKey())).toThrow();

    // c still receives public packets and has the previous key but will not get the new one.
    a.setRelayMediaPeer?.(c.selfId, false);
    await vi.advanceTimersByTimeAsync(500);
    capture.send(later);
    network.sockets[1]!.inject(previouslySent);
    await settle();
    expect(bPlayer.push).toHaveBeenLastCalledWith(later);
    expect(bPlayer.push).toHaveBeenCalledTimes(2);
    expect(cPlayer.push).toHaveBeenCalledTimes(1);
    expect(audio()[1]!.event.content.slice(0, 9)).not.toBe(previouslySent.content.slice(0, 9));

    track.enabled = false;
    a.setMicMuted?.(track, true);
    capture.send(later);
    expect(audio()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(3_001);
    expect(bPlayer.close).toHaveBeenCalledOnce();
    expect(end).toHaveBeenCalledExactlyOnceWith(a.selfId);
    a.removeVoiceStream?.(b.selfId);
    expect(capture.close).toHaveBeenCalledOnce();
  });

  it('выбрасывает просроченную сборку, не принимает запоздалый повтор после ухода', async () => {
    const { tag, presenceKey } = await roomSecrets();
    const channel = await connect([RELAYS[0]!]);
    const socket = network.sockets[0]!;
    const remote = generateSecretKey();
    const remoteId = getPublicKey(remote);
    const conversation = nip44.utils.getConversationKey(remote, channel.selfId);
    const received = vi.fn();
    const left = vi.fn();
    const joined = vi.fn();
    channel.onMessage = received;
    channel.onPeerLeave = left;
    channel.onPeerJoin = joined;
    const up = presence(remote, tag, presenceKey);
    socket.inject(up);

    const fragment = (transfer: string, index: string, text: string) => event(remote, [['t', tag], ['p', channel.selfId]],
      nip44.encrypt(`F${transfer}${index}02${text}`, conversation));
    const expired = '1'.repeat(32);
    socket.inject(fragment(expired, '00', '{"t":'));
    await vi.advanceTimersByTimeAsync(12_100);
    socket.inject(fragment(expired, '01', '"queue"}'));
    socket.inject(fragment(expired, '00', '{"t":'));
    const interrupted = '2'.repeat(32);
    socket.inject(fragment(interrupted, '00', '{"t":'));
    await settle();
    expect(received).not.toHaveBeenCalled();

    const down = presence(remote, tag, presenceKey, Date.now() + 1, '-');
    socket.inject(down);
    socket.inject(down);
    socket.inject(up);
    socket.inject(fragment(interrupted, '01', '"queue"}'));
    socket.inject(makeData(remote, tag, channel.selfId, { t: 'chat', d: 'late' }));
    await settle();
    expect(channel.knownPeers()).toEqual([]);
    expect(joined).toHaveBeenCalledExactlyOnceWith(remoteId);
    expect(left).toHaveBeenCalledExactlyOnceWith(remoteId);
    expect(received).not.toHaveBeenCalled();
  });

  it('переподписывается с тем же ephemeral pubkey, обновляет маршруты и удаляет пира по TTL', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const a = await connect([RELAYS[0]!]);
    const b = await connect([RELAYS[0]!]);
    const aSocket = network.sockets[0]!;
    const bSocket = network.sockets[1]!;
    const left = vi.fn();
    const joined = vi.fn();
    a.onPeerLeave = left;
    a.onPeerJoin = joined;
    const originalAId = a.selfId;
    const lateCallback = aSocket.onmessage!;
    const originalBPresence = network.publications.find(({ socket }) => socket === bSocket)!.event;
    aSocket.deliver(['CLOSED', aSocket.request?.id, 'closed: retry']);
    expect(a.relayCount()).toBe(0);
    lateCallback({ data: JSON.stringify(['EOSE', 'hw']) });
    expect(a.relayCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(a.relayCount()).toBe(1);
    const newSocket = network.sockets[2]!;
    expect(network.publications.find(({ socket }) => socket === newSocket)?.event.pubkey).toBe(originalAId);
    expect(left).not.toHaveBeenCalled();

    // The fresh subscription solicited presence, so recovery did not wait for the heartbeat.
    const bReceive = vi.fn();
    b.onMessage = bReceive;
    a.send({ t: 'site-url', d: 'https://site.test/new' }, b.selfId);
    await settle();
    expect(bReceive).toHaveBeenCalledExactlyOnceWith({ t: 'site-url', d: 'https://site.test/new' }, originalAId);

    network.forwards = ({ event }) => event.pubkey !== b.selfId;
    await vi.advanceTimersByTimeAsync(45_000);
    newSocket.inject(originalBPresence);
    await settle();
    expect(a.knownPeers()).toEqual([]);
    expect(joined).toHaveBeenCalledExactlyOnceWith(b.selfId);
    expect(left).toHaveBeenCalledExactlyOnceWith(b.selfId);
    vi.restoreAllMocks();
  });

  it('отправляет goodbye, отменяет переподключения и закрывает все сокеты при leave()', async () => {
    const a = await connect();
    const b = await connect();
    const left = vi.fn();
    a.onPeerLeave = left;
    network.sockets[3]!.close(); // A retry is now waiting on B's second relay.
    b.leave();
    b.leave();
    await settle();
    expect(left).toHaveBeenCalledExactlyOnceWith(b.selfId);
    expect(b.knownPeers()).toEqual([]);
    expect(b.relayCount()).toBe(0);
    expect(b.onMessage).toBeNull();
    const bSocket = network.sockets[2]!;
    expect(bSocket.readyState).toBe(3);
    expect(JSON.parse(bSocket.wires.at(-1)!)).toEqual(['CLOSE', 'hw']);
    expect(bSocket.onmessage).toBeNull();
    a.leave();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(network.sockets).toHaveLength(4);
    expect(network.sockets.every((socket) => socket.readyState === 3)).toBe(true);
  });

  it('завершается ошибкой и освобождает сокеты, если ни одна подписка не подтверждена', async () => {
    network.eose = false;
    const pending = connectRelayRoom(ROOM, { relayUrls: RELAYS });
    const failure = expect(pending).rejects.toThrow('Не удалось подписаться');
    await network.opened(2);
    await vi.advanceTimersByTimeAsync(5_001);
    await failure;
    expect(network.sockets.every((socket) => socket.readyState === 3)).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
