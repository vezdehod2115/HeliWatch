import { createUlid, type RoomMode } from '../../net/protocol';
import { addPeerTime, closeSession, heartbeatSession, openSession, type SessionEndReason, type SessionPeer } from '../../db/repo/stats';
import { touchFriendMeet } from '../../db/repo/friends';

export const STATS_TICK_MS = 30_000;
export interface SessionTrackerOptions {
  code: string;
  mode: RoomMode;
  isPlaying: () => boolean;
  isMicOn: () => boolean;
  now?: () => number;
}
interface Segment { from: number; until: number; peers: SessionPeer[]; playing: boolean; mic: boolean }

/** Capture intervals synchronously; serialize storage so stop always follows open and pending writes. */
export class SessionTracker {
  private readonly id = createUlid();
  private readonly now: () => number;
  private readonly seen = new Set<string>();
  private peers: SessionPeer[] = [];
  private segments: Segment[] = [];
  private started = false;
  private ended = false;
  private lastTick = 0;
  private playing = false;
  private mic = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private writes: Promise<void> = Promise.resolve();

  constructor(private readonly options: SessionTrackerOptions) {
    this.now = options.now ?? Date.now;
  }
  get sessionId(): string { return this.id; }

  private enqueue(action: () => Promise<void>): Promise<void> {
    this.writes = this.writes.then(action).catch((error) => {
      console.error('[heliwatch] Не удалось сохранить статистику', error);
    });
    return this.writes;
  }

  start(hostUserId: string | null, peers: SessionPeer[]): Promise<void> {
    if (this.started || this.ended) return this.writes;
    this.started = true;
    this.lastTick = this.now();
    this.peers = peers.slice();
    this.playing = this.options.isPlaying();
    this.mic = this.options.isMicOn();
    const startedAt = this.lastTick;
    const opening = this.enqueue(async () => {
      await openSession({ id: this.id, roomCode: this.options.code, mode: this.options.mode, startedAt, peers, hostUserId });
      await this.applyPeers(peers, startedAt);
    });
    // Install before awaiting SQLite: stop can always clear the timer.
    this.timer = setInterval(() => { void this.tick(); }, STATS_TICK_MS);
    return opening;
  }

  private capture(): void {
    if (!this.started) return;
    const until = Math.max(this.lastTick, this.now());
    if (until > this.lastTick) this.segments.push({ from: this.lastTick, until, peers: this.peers,
      playing: this.playing, mic: this.mic });
    this.lastTick = until;
  }

  updateActivity(playing = this.options.isPlaying(), mic = this.options.isMicOn()): void {
    if (playing === this.playing && mic === this.mic) return;
    this.capture();
    this.playing = playing;
    this.mic = mic;
  }

  updatePeers(peers: SessionPeer[]): Promise<void> {
    if (!this.started) return this.writes;
    if (peers.length !== this.peers.length || peers.some((p, i) => p.userId !== this.peers[i]?.userId)) this.capture();
    this.peers = peers.slice();
    const at = this.now();
    return this.enqueue(async () => {
      await heartbeatSession(this.id, at, peers);
      await this.applyPeers(peers, at);
    });
  }

  private async applyPeers(peers: SessionPeer[], at: number): Promise<void> {
    for (const peer of peers) {
      if (this.seen.has(peer.userId)) continue;
      this.seen.add(peer.userId);
      await addPeerTime({ peerUserId: peer.userId, at, secondsTotal: 0, mode: this.options.mode, newSession: true });
      await touchFriendMeet(peer.userId, at);
    }
  }

  private async save(segments: Segment[]): Promise<void> {
    for (const segment of segments) {
      let from = segment.from;
      while (from < segment.until) {
        const date = new Date(from);
        date.setHours(24, 0, 0, 0);
        const until = Math.min(segment.until, date.getTime());
        const seconds = (until - from) / 1000;
        for (const peer of segment.peers) await addPeerTime({ peerUserId: peer.userId, at: from,
          secondsTotal: seconds, secondsWatch: segment.playing ? seconds : 0,
          secondsVoice: segment.mic ? seconds : 0, mode: this.options.mode });
        from = until;
      }
    }
  }

  private tick(): Promise<void> {
    if (!this.started) return this.writes;
    this.capture();
    const segments = this.segments.splice(0);
    const peers = this.peers;
    const at = this.now();
    return this.enqueue(async () => { await this.save(segments); await heartbeatSession(this.id, at, peers); });
  }

  stop(reason: SessionEndReason): Promise<void> {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    if (!this.started) return Promise.resolve();
    this.capture();
    this.started = false;
    this.ended = true;
    const segments = this.segments.splice(0);
    const at = this.now();
    return this.enqueue(async () => {
      try {
        await this.save(segments);
      } finally {
        await closeSession(this.id, at, reason);
      }
    });
  }
}
