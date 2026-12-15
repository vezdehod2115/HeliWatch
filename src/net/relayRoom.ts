/* HeliWatch over ephemeral Nostr events: addressable messages and admitted media, no WebRTC. */
import { finalizeEvent, generateSecretKey, getPublicKey, verifyEvent } from 'nostr-tools/pure';
import type { Event as NostrEvent } from 'nostr-tools/pure';
import { v2 as nip44 } from 'nostr-tools/nip44';
import { RelayVoiceLink } from './relayVoiceLink';
import type { Channel } from './transport';

const RELAYS = [
  'wss://relay.primal.net',
  'wss://relay.snort.social',
  'wss://relay.damus.io',
  'wss://nostr.oxtr.dev',
  'wss://purplerelay.com',
] as const;
const KIND = 20_001;
const SUB = 'hw'; // Scoped to a single socket; old socket callbacks are ignored.
const OPEN = 1;
const SUBSCRIBE_TIMEOUT = 5_000;
const TICK = 500;
const PRESENCE_INTERVAL = 15_000;
const PRESENCE_REPLY_GAP = 2_000;
const PEER_TTL = 45_000;
const FRESH_FOR = 25_000;
const FUTURE_SKEW = 10_000;
const EARLY_TTL = 4_000;
const ASSEMBLY_TTL = 12_000;
const OUTBOX_TTL = 12_000;
const DEDUPE_TTL = FRESH_FOR + FUTURE_SKEW + 1_000;

// F + 32-hex transfer id + 2-hex index + 2-hex count + UTF-8 JSON slice.
// At most 2537 bytes before NIP-44 padding: 3504 base64 chars, <4 KiB on wire.
const CHUNK_BYTES = 2_500;
const FRAGMENT_HEADER = 37;
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_CHUNKS = Math.ceil(MAX_MESSAGE_BYTES / (CHUNK_BYTES - 3));
const MAX_CIPHERTEXT = 3_504;
const MAX_WIRE = 4_096;
const MAX_BUFFERED = 48 * 1024;
const MAX_PEERS = 32;
const MAX_SEEN = 1_024;
const MAX_EARLY = 24;
const MAX_ASSEMBLIES = 12;
const MAX_ASSEMBLIES_PER_PEER = 3;
const MAX_RETIRED_TRANSFERS = 256;
const MAX_OUTBOX = 96;
const MAX_BULK_OUTBOX = 144;
const BULK_OUTBOX_TTL = 19_000;
const MAX_DELIVERIES = 16;
const MAX_DELIVERY_BYTES = 128 * 1024;
const IN_BURST = 64;
const IN_PER_MS = 32 / 1000; // Per socket, before signature verification.
const OUT_BURST = 8;
const OUT_PER_MS = 24 / 1000; // Per room, counting copies sent to backup relays.
const BULK_BURST = 4;
const BULK_PER_MS = 16 / 1000; // Leave room for commands and chat while transferring photos.
const OUTBOX_TICK = 100;
const CONTROL_RESERVE = 2;
const AUDIO_BURST = 3;
const AUDIO_PER_MS = 7 / 1000; // No queue: don't replay a conversation after a network stall.
const AUDIO_FRESH_MS = 5_000;
const HEX_64 = /^[0-9a-f]{64}$/;
const HEX_128 = /^[0-9a-f]{128}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });

interface Budget {
  tokens: number;
  at: number;
}

interface RelayLink {
  url: string;
  socket: WebSocket | null;
  requested: boolean;
  readyAt: number | null;
  actionAt: number;
  failures: number;
  replyAt: number;
  input: Budget;
  writesOk: boolean;
  writeRetryAt: number;
  publications: Map<string, { expiresAt: number; onReject?: () => void }>;
}

interface Peer {
  id: string;
  key: Uint8Array;
  presenceAt: number;
  expiresAt: number;
  dataAfter: number;
  routes: Map<RelayLink, number>;
  announcedBy: Channel['onPeerJoin'];
}

interface EarlyFrame {
  event: NostrEvent;
  link: RelayLink;
  socket: WebSocket;
  expiresAt: number;
}

interface Assembly {
  count: number;
  pieces: Map<number, string>;
  bytes: number;
  expiresAt: number;
}

interface Outbound {
  peer: Peer;
  text: string;
  backup: boolean;
  expiresAt: number;
  isPending?: () => boolean;
  priority?: number;
}

interface Delivery {
  peer: Peer;
  value: unknown;
  bytes: number;
  expiresAt: number;
  bulk: boolean;
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function hexByte(value: number): string {
  return value.toString(16).padStart(2, '0');
}

function refill(budget: Budget, now: number, burst: number, perMs: number): void {
  budget.tokens = Math.min(burst, budget.tokens + Math.max(0, now - budget.at) * perMs);
  budget.at = now;
}

function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
}

function fresh(createdAt: number, now: number): boolean {
  return createdAt * 1000 >= now - FRESH_FOR && createdAt * 1000 <= now + FUTURE_SKEW;
}

function tagIs(value: unknown, name: string, content: string): boolean {
  return Array.isArray(value) && value.length === 2 && value[0] === name && value[1] === content;
}

function readEvent(value: unknown, roomTag: string, selfId: string, now: number): NostrEvent | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const event = value as Partial<NostrEvent>;
  const { pubkey, id, sig, content, tags, created_at } = event;
  if (event.kind !== KIND || typeof created_at !== 'number' || !Number.isSafeInteger(created_at) ||
      !fresh(created_at, now) || typeof pubkey !== 'string' || pubkey === selfId || !HEX_64.test(pubkey) ||
      typeof id !== 'string' || !HEX_64.test(id) || typeof sig !== 'string' || !HEX_128.test(sig) ||
      typeof content !== 'string' || content.length < 132 ||
      !Array.isArray(tags) || !tagIs(tags[0], 't', roomTag)) return null;
  // Exact tag shapes prevent duplicate/ambiguous room or recipient tags.
  if (tags.length === 2 && tagIs(tags[1], 'v', '1')) {
    if (content.length > MAX_CIPHERTEXT + 9 || !content.startsWith('V')) return null;
  } else if (content.length > MAX_CIPHERTEXT ||
      (tags.length !== 1 && (tags.length !== 2 || !tagIs(tags[1], 'p', selfId)))) return null;
  return event as NostrEvent;
}

function encodeData(value: unknown, bulk: boolean): string[] | null {
  let json: string | undefined;
  try { json = JSON.stringify(value); } catch { return null; }
  if (json === undefined || json.length > MAX_MESSAGE_BYTES) return null;
  const bytes = encoder.encode(json);
  if (bytes.length > MAX_MESSAGE_BYTES) return null;
  if (bytes.length <= CHUNK_BYTES) return [`${bulk ? 'I' : 'D'}${json}`];
  const parts: string[] = [];
  for (let from = 0; from < bytes.length;) {
    let to = Math.min(from + CHUNK_BYTES, bytes.length);
    // The split must not separate the bytes of a multibyte code point.
    while (to < bytes.length && (bytes[to]! & 0xc0) === 0x80) to--;
    parts.push(decoder.decode(bytes.subarray(from, to)));
    from = to;
  }
  const id = hex(crypto.getRandomValues(new Uint8Array(16)));
  return parts.map((part, index) => `${bulk ? 'B' : 'F'}${id}${hexByte(index)}${hexByte(parts.length)}${part}`);
}

class RelayRoom implements Channel {
  readonly strategy = 'relay';
  readonly selfId: string;
  readonly subscribed: Promise<void>;
  onPeerLeave: Channel['onPeerLeave'] = null;
  onBlobMessage: Channel['onBlobMessage'] = null;
  onPeerStream: Channel['onPeerStream'] = null;
  onPeerVoiceEnd: Channel['onPeerVoiceEnd'] = null;

  private readonly secret = generateSecretKey();
  private readonly links: RelayLink[];
  private readonly peers = new Map<string, Peer>();
  // Explicit goodbye is terminal for an ephemeral key. On timeout the same key can rejoin,
  // but frames from its old transport session must not reach the new peer instance.
  private readonly departed = new Map<string, { terminal: boolean; at: number }>();
  private readonly seen = new Map<string, number>();
  private readonly early = new Map<string, EarlyFrame>();
  private readonly assemblies = new Map<string, Assembly>();
  private readonly retiredTransfers = new Map<string, number>();
  private readonly output: Budget = { tokens: OUT_BURST, at: Date.now() };
  private readonly bulkBudget: Budget = { tokens: BULK_BURST, at: Date.now() };
  private readonly audioBudget: Budget = { tokens: AUDIO_BURST, at: Date.now() };
  private readonly mediaPeers = new Set<string>();
  private readonly audioSeen = new Map<string, number>();
  private readonly voice = new RelayVoiceLink({
    key: (id, text) => this.sendVoiceKey(id, text),
    audio: (ids, text) => this.publishAudio(ids, text),
    stream: (id, stream) => {
      if (stream) this.onPeerStream?.(stream, id, { kind: 'voice' });
      else this.onPeerVoiceEnd?.(id);
    },
  });
  private outbox: Outbound[] = [];
  private bulkOutbox: Outbound[] = [];
  private deliveries: Delivery[] = [];
  private deliveryScheduled = false;
  private joinListener: Channel['onPeerJoin'] = null;
  private messageListener: Channel['onMessage'] = null;
  private resolveSubscription: (() => void) | undefined;
  private startTimer: ReturnType<typeof setTimeout> | undefined;
  private outboxTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly timer: ReturnType<typeof setInterval>;
  private lastPresenceAt = -1;
  private nextPresenceAt = Date.now() + PRESENCE_INTERVAL;
  private closed = false;

  constructor(private readonly roomTag: string, private readonly presenceKey: Uint8Array, urls: readonly string[]) {
    this.selfId = getPublicKey(this.secret);
    this.links = urls.map((url) => ({
      url, socket: null, requested: false, readyAt: null, actionAt: 0, failures: 0,
      replyAt: 0, input: { tokens: IN_BURST, at: 0 }, writesOk: false, writeRetryAt: 0,
      publications: new Map(),
    }));
    this.subscribed = new Promise<void>((resolve, reject) => {
      this.resolveSubscription = resolve;
      this.startTimer = setTimeout(() => {
        reject(new Error('Не удалось подписаться на реле комнаты. Проверьте интернет.'));
      }, SUBSCRIBE_TIMEOUT);
    });
    this.timer = setInterval(() => this.tick(), TICK);
    for (const link of this.links) this.open(link, Date.now());
  }

  get onPeerJoin(): Channel['onPeerJoin'] { return this.joinListener; }
  set onPeerJoin(listener: Channel['onPeerJoin']) {
    if (this.closed || this.joinListener === listener) return;
    this.joinListener = listener;
    if (listener) for (const peer of this.peers.values()) this.announce(peer);
  }

  get onMessage(): Channel['onMessage'] { return this.messageListener; }
  set onMessage(listener: Channel['onMessage']) {
    if (this.closed) return;
    this.messageListener = listener;
    this.scheduleDelivery();
  }

  knownPeers(): string[] { return [...this.peers.keys()]; }

  relayCount(): number {
    return this.links.filter((link) => link.readyAt !== null && link.socket?.readyState === OPEN).length;
  }

  send(value: unknown, to?: string): void {
    // Presence is NOT admission. Fail closed for any accidental RoomClient broadcast.
    if (this.closed || !to) return;
    const now = Date.now();
    const peer = this.peers.get(to);
    if (!peer || peer.expiresAt <= now) return;
    const frames = encodeData(value, false);
    if (!frames || this.outbox.length + frames.length > MAX_OUTBOX) return;
    const type = value && typeof value === 'object' ? (value as { t?: unknown }).t : undefined;
    const transient = type === 'reaction' || type === 'typing';
    const priority = typeof type === 'string' && !/^(room-chat$|chat$|reaction$|typing$|image-)/.test(type) ? 1 : 0;
    for (const text of frames) {
      this.outbox.push({ peer, text, priority, backup: frames.length === 1,
        expiresAt: now + (transient ? 1500 : OUTBOX_TTL),
        ...(transient ? { isPending: () => typeof document === 'undefined' || !document.hidden } : {}) });
    }
    this.flushOutbox(now);
  }

  sendBlob(): void { /* Direct-room DataChannel frames are not used in this transport. */ }

  sendBulk(value: unknown, to: string, isPending: () => boolean): boolean {
    if (this.closed || !this.mediaPeers.has(to) || !isPending()) return false;
    const now = Date.now();
    const peer = this.peers.get(to);
    if (!peer || peer.expiresAt <= now) return false;
    const frames = encodeData(value, true);
    if (!frames || this.bulkOutbox.length + frames.length > MAX_BULK_OUTBOX) return false;
    const current = () => this.mediaPeers.has(to) && isPending();
    for (const text of frames) {
      this.bulkOutbox.push({ peer, text, backup: true, expiresAt: now + BULK_OUTBOX_TTL, isPending: current });
    }
    this.flushOutbox(now);
    return true;
  }

  setRelayMediaPeer(peerId: string, allowed: boolean): void {
    if (allowed) {
      if (this.closed || !this.peers.has(peerId)) return;
      this.mediaPeers.add(peerId);
    } else {
      this.mediaPeers.delete(peerId);
      for (const key of this.assemblies.keys()) if (key.startsWith(`${peerId}:B`)) this.retireTransfer(key, Date.now());
      this.bulkOutbox = this.bulkOutbox.filter((frame) => frame.peer.id !== peerId);
      this.outbox = this.outbox.filter((frame) => !frame.isPending || frame.peer.id !== peerId);
      this.deliveries = this.deliveries.filter((item) => !item.bulk || item.peer.id !== peerId);
    }
    this.voice.allow(peerId, allowed);
  }

  addVoiceStream(stream: MediaStream, peerId: string): void { this.voice.addTarget(stream, peerId); }
  removeVoiceStream(peerId: string): void { this.voice.removeTarget(peerId); }
  setMicMuted(): void { this.voice.resetCapture(); }

  private sendVoiceKey(peerId: string, text: string): void {
    const peer = this.peers.get(peerId);
    const now = Date.now();
    if (this.closed || !peer || peer.expiresAt <= now || !this.mediaPeers.has(peerId) || this.outbox.length >= MAX_OUTBOX) return;
    this.outbox.push({ peer, text, backup: true, expiresAt: now + TICK * 4, isPending: () => this.mediaPeers.has(peerId) });
    this.flushOutbox(now);
  }

  leave(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.startTimer);
    clearTimeout(this.outboxTimer);
    this.resolveSubscription = undefined;
    this.advertise('-', this.links, Date.now());
    for (const link of this.links) this.closeSocket(link, true);
    this.joinListener = this.onPeerLeave = this.messageListener = this.onBlobMessage = this.onPeerStream = this.onPeerVoiceEnd = null;
    this.voice.close();
    this.mediaPeers.clear();
    this.audioSeen.clear();
    for (const peer of this.peers.values()) peer.key.fill(0);
    this.peers.clear();
    this.departed.clear();
    this.seen.clear();
    this.early.clear();
    this.assemblies.clear();
    this.retiredTransfers.clear();
    this.outbox = [];
    this.bulkOutbox = [];
    this.deliveries = [];
    this.secret.fill(0);
    this.presenceKey.fill(0);
  }

  private open(link: RelayLink, now: number): void {
    try {
      const socket = new WebSocket(link.url);
      link.socket = socket;
      link.actionAt = now + SUBSCRIBE_TIMEOUT;
      link.input = { tokens: IN_BURST, at: now };
      socket.onopen = () => {
        if (this.closed || link.socket !== socket) return;
        link.requested = true;
        if (!this.write(link, JSON.stringify(['REQ', SUB, {
          kinds: [KIND], '#t': [this.roomTag], since: Math.floor((Date.now() - FRESH_FOR) / 1000), limit: 0,
        }]))) this.retry(link, Date.now());
      };
      socket.onmessage = ({ data }) => {
        if (!this.closed && link.socket === socket && link.requested) this.receive(link, socket, data);
      };
      socket.onerror = socket.onclose = () => {
        if (!this.closed && link.socket === socket) this.retry(link, Date.now());
      };
    } catch {
      this.retry(link, now);
    }
  }

  private closeSocket(link: RelayLink, unsubscribe = false): void {
    const socket = link.socket;
    if (unsubscribe && link.requested) this.write(link, JSON.stringify(['CLOSE', SUB]));
    link.socket = null;
    link.readyAt = null;
    link.requested = false;
    link.writesOk = false;
    link.writeRetryAt = 0;
    link.replyAt = 0;
    link.publications.clear();
    if (!socket) return;
    socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
    try { socket.close(); } catch { /* It may already be closed. */ }
  }

  private retry(link: RelayLink, now: number): void {
    if (link.readyAt !== null && now - link.readyAt >= 30_000) link.failures = 0;
    this.closeSocket(link);
    for (const peer of this.peers.values()) peer.routes.delete(link);
    const delay = 2_000 * 2 ** Math.min(5, link.failures++);
    link.actionAt = now + Math.min(60_000, delay * (0.8 + Math.random() * 0.4));
  }

  private ready(link: RelayLink, now: number): boolean {
    if (link.readyAt !== null) return false;
    link.readyAt = now;
    clearTimeout(this.startTimer);
    this.resolveSubscription?.();
    this.resolveSubscription = undefined;
    // Ask existing peers to announce again: the socket may have reconnected
    // without either endpoint's peer TTL expiring.
    this.advertise('?', [link], now);
    return true;
  }

  private write(link: RelayLink, wire: string): boolean {
    const socket = link.socket;
    if (socket?.readyState !== OPEN || socket.bufferedAmount + wire.length > MAX_BUFFERED) return false;
    try { socket.send(wire); return true; } catch { return false; }
  }

  private sign(content: string, tags: string[][], createdAt: number): NostrEvent {
    return finalizeEvent({ kind: KIND, created_at: createdAt, tags, content }, this.secret);
  }

  private publish(link: RelayLink, event: NostrEvent, wire: string, now: number, onReject?: () => void): boolean {
    remember(link.publications, event.id, { expiresAt: now + DEDUPE_TTL, onReject }, 64);
    if (this.write(link, wire)) return true;
    link.publications.delete(event.id);
    return false;
  }

  private advertise(flag: '+' | '?' | '-', possible: readonly RelayLink[], now: number): void {
    const links = possible.filter((link) => link.readyAt !== null && link.socket?.readyState === OPEN &&
      (flag === '-' || link.writeRetryAt <= now));
    if (!links.length) return;
    const at = this.lastPresenceAt = Math.max(this.lastPresenceAt + 1, now);
    // Bind the shared-key proof to the signer and timestamp. Copying ciphertext
    // into a fresh event signed by a key that doesn't know the room cannot add a peer.
    const content = nip44.encrypt(`${flag}${this.selfId}${at}`, this.presenceKey);
    const signed = this.sign(content, [['t', this.roomTag]], Math.floor(at / 1000));
    const wire = JSON.stringify(['EVENT', signed]);
    for (const link of links) this.publish(link, signed, wire, now);
  }

  private receive(link: RelayLink, socket: WebSocket, raw: unknown): void {
    if (typeof raw !== 'string' || raw.length > MAX_WIRE) return;
    let message: unknown;
    try { message = JSON.parse(raw); } catch { return; }
    if (!Array.isArray(message)) return;
    const [type, subOrId, value] = message;
    const now = Date.now();
    if (type === 'OK') {
      const publication = typeof subOrId === 'string' ? link.publications.get(subOrId) : undefined;
      if (publication && typeof value === 'boolean') {
        link.publications.delete(subOrId);
        link.writesOk = value;
        link.writeRetryAt = value ? 0 : now + 10_000;
        if (!value) {
          publication.onReject?.();
          this.flushOutbox(now);
        }
      }
      return;
    }
    if (subOrId !== SUB) return;
    if (type === 'EOSE') { this.ready(link, now); return; }
    if (type === 'CLOSED') { this.retry(link, now); return; }
    if (type !== 'EVENT') return;
    const event = readEvent(value, this.roomTag, this.selfId, now);
    if (!event) return;
    const data = event.tags.length === 2;
    const audio = data && event.tags[1]?.[0] === 'v';
    const peer = this.peers.get(event.pubkey);
    if (audio) {
      if (!peer || peer.expiresAt <= now || event.created_at * 1000 < now - AUDIO_FRESH_MS ||
          this.audioSeen.has(event.id) || !this.voice.canReceive(peer.id)) return;
    } else if (data && (this.seen.has(event.id) || this.early.has(event.id))) return;
    // Other recipients' packets and duplicates don't consume the signature budget.
    refill(link.input, now, IN_BURST, IN_PER_MS);
    if (link.input.tokens < 1) return;
    link.input.tokens--;
    // JSON.parse produced a fresh object; verifyEvent's internal symbol cache
    // cannot be populated by the relay. Never trust a sender field in plaintext.
    try { if (!verifyEvent(event)) return; } catch { return; }
    if (audio && peer) {
      remember(this.audioSeen, event.id, now + AUDIO_FRESH_MS + FUTURE_SKEW, 384);
      this.voice.receiveAudio(peer.id, event.content, now);
      return;
    }
    if (!data) {
      this.receivePresence(event, link, now);
      return;
    }
    if (peer && peer.expiresAt > now) this.receiveData(peer, event, link, socket, now);
    else if (!this.departed.get(event.pubkey)?.terminal && this.early.size < MAX_EARLY &&
             [...this.early.values()].filter((frame) => frame.event.pubkey === event.pubkey).length < 4) {
      // Reordering across relays is possible. No peer/callback/key is created
      // from these addressed frames until independent room presence is verified.
      this.early.set(event.id, { event, link, socket, expiresAt: now + EARLY_TTL });
    }
  }

  private receivePresence(event: NostrEvent, link: RelayLink, now: number): void {
    let text: string;
    try { text = nip44.decrypt(event.content, this.presenceKey); } catch { return; }
    const flag = text[0];
    const stamp = text.slice(65);
    if ((flag !== '+' && flag !== '?' && flag !== '-') || text.slice(1, 65) !== event.pubkey || !/^\d{1,14}$/.test(stamp)) return;
    const at = Number(stamp);
    if (Math.floor(at / 1000) !== event.created_at || at > now + FUTURE_SKEW) return;
    let peer = this.peers.get(event.pubkey);
    if (peer && peer.expiresAt <= now) {
      this.removePeer(peer, now, false);
      peer = undefined;
    }
    if (this.closed) return;
    const previous = this.departed.get(event.pubkey);
    if (previous?.terminal) return;
    if (flag === '-') {
      if (peer && at <= peer.presenceAt) return;
      if (peer) this.removePeer(peer, now, true);
      else this.recordDeparture(event.pubkey, now, true);
      if (!this.closed) this.ready(link, now);
      return;
    }
    const isNew = !peer;
    const isNewer = !peer || at > peer.presenceAt;
    if (!peer) {
      if (this.peers.size >= MAX_PEERS) return;
      let key: Uint8Array;
      try { key = nip44.utils.getConversationKey(this.secret, event.pubkey); } catch { return; }
      peer = {
        id: event.pubkey, key, presenceAt: at, expiresAt: now + PEER_TTL,
        dataAfter: previous ? Math.floor(at / 1000) : 0,
        routes: new Map(), announcedBy: null,
      };
      this.peers.set(peer.id, peer);
      this.departed.delete(peer.id);
    } else if (isNewer) {
      peer.presenceAt = at;
      peer.expiresAt = now + PEER_TTL;
    }
    // A copy arriving via a second relay establishes a route, not another join or TTL renewal.
    peer.routes.set(link, Math.max(peer.routes.get(link) ?? 0, Math.min(now, at) + PEER_TTL));
    const activated = this.ready(link, now);
    // Reply on the shared relay before RoomClient can send its first addressed hello.
    if (!activated && isNewer && (isNew || flag === '?') && now >= link.replyAt) {
      link.replyAt = now + PRESENCE_REPLY_GAP;
      this.advertise('+', [link], now);
    }
    if (!isNew) return;
    this.announce(peer);
    for (const [id, frame] of this.early) {
      if (frame.event.pubkey !== peer.id) continue;
      this.early.delete(id);
      if (frame.expiresAt > now && this.peers.get(peer.id) === peer) {
        this.receiveData(peer, frame.event, frame.link, frame.socket, now);
      }
    }
  }

  private receiveData(peer: Peer, event: NostrEvent, link: RelayLink, socket: WebSocket, now: number): void {
    if (event.created_at < peer.dataAfter || !fresh(event.created_at, now) ||
        this.seen.has(event.id) || this.seen.size >= MAX_SEEN) return;
    let text: string;
    try { text = nip44.decrypt(event.content, peer.key); } catch { return; }
    const kind = text[0];
    const bulk = kind === 'I' || kind === 'B';
    if ((bulk || kind === 'K') && !this.mediaPeers.has(peer.id)) return;
    this.seen.set(event.id, event.created_at * 1_000 + FRESH_FOR);
    if (kind === 'D' || kind === 'I') {
      const value = text.slice(1);
      const bytes = encoder.encode(value).length;
      if (bytes > CHUNK_BYTES || !this.acceptJson(peer, value, bytes, now, bulk)) return;
    } else if (kind === 'F' || kind === 'B') {
      if (!this.acceptFragment(peer, text, now, bulk)) return;
    } else if (kind === 'K') {
      this.voice.receiveKey(peer.id, text);
    } else return;
    if (link.socket === socket) {
      peer.routes.set(link, now + PEER_TTL);
      this.ready(link, now);
    }
  }

  private acceptFragment(peer: Peer, text: string, now: number, bulk: boolean): boolean {
    const header = text.slice(1, FRAGMENT_HEADER);
    if (!/^[0-9a-f]{36}$/.test(header)) return false;
    const index = Number.parseInt(header.slice(32, 34), 16);
    const count = Number.parseInt(header.slice(34), 16);
    const part = text.slice(FRAGMENT_HEADER);
    const bytes = encoder.encode(part).length;
    if (count < 2 || count > MAX_CHUNKS || index >= count || bytes === 0 || bytes > CHUNK_BYTES) return false;
    const prefix = `${peer.id}:`;
    const key = `${prefix}${text[0]}${header.slice(0, 32)}`;
    if (this.retiredTransfers.has(key)) return false;
    let assembly = this.assemblies.get(key);
    if (!assembly) {
      if (this.assemblies.size >= MAX_ASSEMBLIES || [...this.assemblies.keys()]
        .filter((name) => name.startsWith(prefix)).length >= MAX_ASSEMBLIES_PER_PEER) return false;
      assembly = { count, pieces: new Map(), bytes: 0, expiresAt: now + ASSEMBLY_TTL };
      this.assemblies.set(key, assembly);
    }
    const existing = assembly.pieces.get(index);
    if (assembly.expiresAt <= now || count !== assembly.count ||
        (existing !== undefined ? existing !== part : assembly.bytes + bytes > MAX_MESSAGE_BYTES)) {
      this.retireTransfer(key, now);
      return false;
    }
    if (existing !== undefined) return true;
    assembly.pieces.set(index, part);
    assembly.bytes += bytes;
    if (assembly.pieces.size === count) {
      this.retireTransfer(key, now);
      const json = Array.from({ length: count }, (_, i) => assembly.pieces.get(i)).join('');
      return this.acceptJson(peer, json, assembly.bytes, now, bulk);
    }
    return true;
  }

  private retireTransfer(key: string, now: number): void {
    this.assemblies.delete(key);
    remember(this.retiredTransfers, key, now + DEDUPE_TTL, MAX_RETIRED_TRANSFERS);
  }

  private acceptJson(peer: Peer, json: string, bytes: number, now: number, bulk: boolean): boolean {
    let value: unknown;
    try { value = JSON.parse(json); } catch { return false; }
    if (this.deliveries.length < MAX_DELIVERIES &&
        this.deliveries.reduce((sum, item) => sum + item.bytes, 0) + bytes <= MAX_DELIVERY_BYTES) {
      this.deliveries.push({ peer, value, bytes, expiresAt: now + EARLY_TTL, bulk });
      this.scheduleDelivery();
    }
    return true;
  }

  private scheduleDelivery(): void {
    if (this.closed || this.deliveryScheduled || !this.messageListener || !this.deliveries.length) return;
    this.deliveryScheduled = true;
    queueMicrotask(() => {
      this.deliveryScheduled = false;
      const now = Date.now();
      while (!this.closed && this.messageListener && this.deliveries.length) {
        const { peer, value, expiresAt } = this.deliveries.shift()!;
        if (expiresAt > now && peer.expiresAt > now && this.peers.get(peer.id) === peer) {
          this.announce(peer);
          if (this.peers.get(peer.id) === peer) this.messageListener?.(value, peer.id);
        }
      }
    });
  }

  private announce(peer: Peer): void {
    const listener = this.joinListener;
    if (!listener || peer.announcedBy === listener) return;
    peer.announcedBy = listener;
    listener(peer.id);
  }

  private recordDeparture(id: string, now: number, terminal: boolean): void {
    remember(this.departed, id, { terminal, at: now }, MAX_PEERS * 4);
    for (const [key, frame] of this.early) if (frame.event.pubkey === id) this.early.delete(key);
  }

  private removePeer(peer: Peer, now: number, terminal: boolean): void {
    this.peers.delete(peer.id);
    this.setRelayMediaPeer(peer.id, false);
    this.recordDeparture(peer.id, now, terminal);
    peer.key.fill(0);
    for (const key of this.assemblies.keys()) if (key.startsWith(`${peer.id}:`)) this.retireTransfer(key, now);
    this.outbox = this.outbox.filter((frame) => frame.peer !== peer);
    this.deliveries = this.deliveries.filter((item) => item.peer !== peer);
    this.onPeerLeave?.(peer.id);
  }

  private hasRoute(peer: Peer, link: RelayLink, now: number): boolean {
    return (peer.routes.get(link) ?? 0) > now && link.readyAt !== null && link.writeRetryAt <= now &&
      link.socket?.readyState === OPEN && link.socket.bufferedAmount + MAX_WIRE <= MAX_BUFFERED;
  }

  private publishAudio(peerIds: Iterable<string>, content: string): void {
    if (this.closed) return;
    const now = Date.now();
    refill(this.audioBudget, now, AUDIO_BURST, AUDIO_PER_MS);
    if (this.audioBudget.tokens < 1) return;
    const targets = [...peerIds].map((id) => this.peers.get(id)).filter((peer): peer is Peer =>
      !!peer && peer.expiresAt > now && this.mediaPeers.has(peer.id));
    const routes = this.links.map((link) => ({ link, peers: targets.filter((peer) => this.hasRoute(peer, link, now)) }))
      .filter((route) => route.peers.length);
    if (!routes.length) return;
    const event = this.sign(content, [['t', this.roomTag], ['v', '1']], Math.floor(now / 1000));
    const wire = JSON.stringify(['EVENT', event]);
    const reached = new Set<Peer>();
    while (routes.length && reached.size < targets.length && this.audioBudget.tokens >= 1) {
      // Usually all listeners share one relay; only add a route for uncovered listeners.
      routes.sort((a, b) => b.peers.length - a.peers.length || Number(b.link.writesOk) - Number(a.link.writesOk));
      const { link, peers } = routes.shift()!;
      this.audioBudget.tokens--;
      if (!this.publish(link, event, wire, now)) continue;
      for (const peer of peers) reached.add(peer);
      for (const route of routes) route.peers = route.peers.filter((peer) => !reached.has(peer));
      if (routes.every((route) => !route.peers.length)) break;
    }
  }

  private flushOutbox(now: number): void {
    if (!this.outbox.length && !this.bulkOutbox.length) return;
    refill(this.output, now, OUT_BURST, OUT_PER_MS);
    refill(this.bulkBudget, now, BULK_BURST, BULK_PER_MS);
    const alive = (frame: Outbound) => frame.expiresAt > now && frame.peer.expiresAt > now && (frame.isPending?.() ?? true);
    this.outbox = this.outbox.filter(alive);
    this.bulkOutbox = this.bulkOutbox.filter(alive);
    this.outbox.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    this.flushFrames(this.outbox, now);
    this.flushFrames(this.bulkOutbox, now, this.bulkBudget);
    // Presence/expiry housekeeping runs every 500 ms. Drain photo fragments more
    // often so their rate budget isn't wasted between those ticks.
    if ((this.outbox.length || this.bulkOutbox.length) && this.outboxTimer === undefined) {
      this.outboxTimer = setTimeout(() => {
        this.outboxTimer = undefined;
        if (!this.closed) this.flushOutbox(Date.now());
      }, OUTBOX_TICK);
    }
  }

  private flushFrames(frames: Outbound[], now: number, extra?: Budget): void {
    const minimum = extra ? CONTROL_RESERVE + 1 : 1;
    for (let i = 0; i < frames.length && this.output.tokens >= minimum && (!extra || extra.tokens >= 1);) {
      const frame = frames[i]!;
      const { peer } = frame;
      const routes = this.links.filter((link) => this.hasRoute(peer, link, now));
      routes.sort((a, b) => Number(b.writesOk) - Number(a.writesOk));
      if (!routes.length) { i++; continue; }
      const copies = frame.backup ? Math.min(2, routes.length) : 1;
      // Keep both copies in this budget window. Removing a fragment after only
      // socket.send loses it when that relay accepts writes but drops delivery.
      if (this.output.tokens < minimum + copies - 1 || (extra && extra.tokens < copies)) break;
      const content = nip44.encrypt(frame.text, peer.key);
      const event = this.sign(content, [['t', this.roomTag], ['p', peer.id]], Math.floor(now / 1000));
      const wire = JSON.stringify(['EVENT', event]);
      let sent = false;
      let attempts = 0;
      for (const link of routes) {
        if (this.output.tokens < minimum || (extra && extra.tokens < 1) || attempts >= 2 || (sent && !frame.backup)) break;
        attempts++;
        this.output.tokens--;
        if (extra) extra.tokens--;
        sent = this.publish(link, event, wire, now, () => {
          const queue = extra ? this.bulkOutbox : this.outbox;
          if (!this.closed && frame.expiresAt > Date.now() && (frame.isPending?.() ?? true) &&
              this.peers.get(peer.id) === peer && peer.expiresAt > Date.now() &&
              queue.length < (extra ? MAX_BULK_OUTBOX : MAX_OUTBOX) && !queue.includes(frame)) queue.push(frame);
        }) || sent;
      }
      if (sent) {
        frames.splice(i, 1);
        if (extra && frames.length > 1) {
          // Preserve fragment order within each recipient while sharing the budget.
          const next = frames.findIndex((item) => item.peer !== peer);
          if (next > 0) frames.push(...frames.splice(0, next));
        }
      }
      else i++;
    }
  }

  private tick(): void {
    if (this.closed) return;
    const now = Date.now();
    for (const link of this.links) {
      if (link.actionAt <= now) {
        if (!link.socket) this.open(link, now);
        else if (link.readyAt === null) this.retry(link, now);
      }
      for (const [id, publication] of link.publications) if (publication.expiresAt <= now) link.publications.delete(id);
    }
    if (now >= this.nextPresenceAt) {
      this.nextPresenceAt = now + PRESENCE_INTERVAL;
      this.advertise('+', this.links, now);
    }
    for (const peer of this.peers.values()) {
      if (peer.expiresAt <= now) this.removePeer(peer, now, false);
      if (this.closed) return;
    }
    for (const [peer, record] of this.departed) if (record.at + PEER_TTL <= now) this.departed.delete(peer);
    for (const [id, expires] of this.seen) if (expires < now) this.seen.delete(id);
    for (const [id, expires] of this.audioSeen) if (expires <= now) this.audioSeen.delete(id);
    for (const [id, frame] of this.early) if (frame.expiresAt <= now) this.early.delete(id);
    for (const [id, assembly] of this.assemblies) if (assembly.expiresAt <= now) this.retireTransfer(id, now);
    for (const [id, expires] of this.retiredTransfers) if (expires <= now) this.retiredTransfers.delete(id);
    this.deliveries = this.deliveries.filter((item) => item.expiresAt > now);
    this.voice.tick(now);
    this.flushOutbox(now);
  }
}

/** Resolves after at least one relay confirms the live subscription, not after peer discovery. */
export async function connectRelayRoom(
  roomId: string,
  options?: { relayUrls?: readonly string[] },
): Promise<Channel> {
  if (roomId.length < 12 || roomId.length > 256) throw new Error('Недопустимый код релейной комнаты.');
  const urls = [...new Set(options?.relayUrls ?? RELAYS)].slice(0, RELAYS.length);
  if (!urls.length) throw new Error('Нет реле для подключения к комнате.');
  const hash = (domain: string) => crypto.subtle.digest('SHA-256', encoder.encode(`heliwatch/relay-room/v1/${domain}\0${roomId}`));
  const [tag, presence] = await Promise.all([hash('tag'), hash('presence')]);
  const room = new RelayRoom(hex(new Uint8Array(tag)), new Uint8Array(presence), urls);
  try {
    await room.subscribed;
    return room;
  } catch (error) {
    room.leave();
    throw error;
  }
}
