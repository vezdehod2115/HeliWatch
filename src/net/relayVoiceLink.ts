import { v2 as nip44 } from 'nostr-tools/nip44';
import {
  createRelayVoicePlayback,
  isRelayVoiceBlock,
  RELAY_VOICE_BYTES,
  startRelayVoiceCapture,
} from '../media/relayVoice';
import { decodeBase64, encodeBase64 } from './relayEncoding';

interface Wire {
  // Both key announcements and receipts are signed and encrypted to one peer by RelayRoom.
  key: (peerId: string, text: string) => void;
  audio: (peerIds: Iterable<string>, text: string) => void;
  stream: (peerId: string, stream: MediaStream | null) => void;
}

interface Remote {
  generation: number;
  key?: Uint8Array;
  lastSequence: number;
  playback?: ReturnType<typeof createRelayVoicePlayback>;
  audioAt: number;
}

const KEY_RETRY_MS = 3_000;
const PLAYBACK_IDLE_MS = 3_000;
const word = (n: number) => n.toString(16).padStart(8, '0');

/** A short-lived key per sender, not the room code. The wire signs each group packet as its sender. */
export class RelayVoiceLink {
  private readonly remotes = new Map<string, Remote>();
  private readonly targets = new Map<string, { keyAt: number; confirmed: boolean }>();
  private capture?: ReturnType<typeof startRelayVoiceCapture>;
  private local?: MediaStream;
  private generation = 0;
  private sequence = 0;
  private key?: Uint8Array;

  constructor(private readonly wire: Wire) {}

  allow(peerId: string, allowed: boolean): void {
    const remote = this.remotes.get(peerId);
    if (allowed) {
      if (!remote) this.remotes.set(peerId, { generation: 0, lastSequence: 0, audioAt: 0 });
      return;
    }
    if (!remote) return;
    this.remotes.delete(peerId);
    remote.key?.fill(0);
    this.stopPlayback(peerId, remote);
    this.removeTarget(peerId);
  }

  addTarget(stream: MediaStream, peerId: string): void {
    if (!this.remotes.has(peerId) || (this.local === stream && this.targets.has(peerId))) return;
    if (this.local !== stream || !this.capture) {
      this.closeCapture();
      try {
        this.capture = startRelayVoiceCapture(stream, (block) => this.send(block));
        this.local = stream;
      } catch (error) {
        console.warn('[heliwatch] не удалось запустить голос через реле', error);
        return;
      }
    }
    this.targets.set(peerId, { keyAt: 0, confirmed: false });
    this.rotateKey();
  }

  removeTarget(peerId: string): void {
    if (!this.targets.delete(peerId)) return;
    if (this.targets.size === 0) this.closeCapture();
    this.rotateKey();
  }

  resetCapture(): void { this.capture?.reset(); }

  canReceive(peerId: string): boolean { return !!this.remotes.get(peerId)?.key; }

  receiveKey(peerId: string, text: string): void {
    const remote = this.remotes.get(peerId);
    if (!remote || !/^K[0-9a-f]{8}(?:[0-9a-f]{64})?$/.test(text)) return;
    const generation = Number.parseInt(text.slice(1, 9), 16);
    if (text.length === 9) {
      const target = this.targets.get(peerId);
      if (target && generation === this.generation) target.confirmed = true;
      return;
    }
    if (generation === 0 || generation < remote.generation) return;
    if (generation > remote.generation) {
      const key = new Uint8Array(32);
      for (let i = 0; i < key.length; i++) key[i] = Number.parseInt(text.slice(9 + i * 2, 11 + i * 2), 16);
      remote.key?.fill(0);
      remote.key = key;
      remote.generation = generation;
      remote.lastSequence = 0;
    }
    this.wire.key(peerId, `K${word(generation)}`);
  }

  receiveAudio(peerId: string, text: string, now: number): void {
    const remote = this.remotes.get(peerId);
    if (!remote?.key || text.slice(0, 9) !== `V${word(remote.generation)}`) return;
    let plain: string;
    try { plain = nip44.decrypt(text.slice(9), remote.key); } catch { return; }
    if (!/^[0-9a-f]{8}$/.test(plain.slice(0, 8))) return;
    const sequence = Number.parseInt(plain.slice(0, 8), 16);
    if (sequence <= remote.lastSequence) return;
    const block = decodeBase64(plain.slice(8), RELAY_VOICE_BYTES);
    if (!block || !isRelayVoiceBlock(block)) return;
    remote.lastSequence = sequence;
    remote.audioAt = now;
    try {
      if (!remote.playback) {
        remote.playback = createRelayVoicePlayback();
        this.wire.stream(peerId, remote.playback.stream);
      }
      remote.playback?.push(block);
    } catch {
      // Listening is best-effort on WebViews without a working audio context.
      this.stopPlayback(peerId, remote);
    }
  }

  tick(now: number): void {
    const key = this.key;
    if (key) {
      for (const [peerId, target] of this.targets) {
        if (target.confirmed || target.keyAt > now) continue;
        target.keyAt = now + KEY_RETRY_MS;
        const hex = Array.from(key, (byte) => byte.toString(16).padStart(2, '0')).join('');
        this.wire.key(peerId, `K${word(this.generation)}${hex}`);
      }
    }
    for (const [peerId, remote] of this.remotes) {
      if (remote.playback && remote.audioAt + PLAYBACK_IDLE_MS <= now) this.stopPlayback(peerId, remote);
    }
  }

  close(): void {
    this.closeCapture();
    this.targets.clear();
    this.key?.fill(0);
    this.key = undefined;
    for (const [peerId, remote] of this.remotes) {
      remote.key?.fill(0);
      this.stopPlayback(peerId, remote);
    }
    this.remotes.clear();
  }

  private rotateKey(): void {
    this.key?.fill(0);
    this.key = this.targets.size ? crypto.getRandomValues(new Uint8Array(32)) : undefined;
    ++this.generation;
    this.sequence = 0;
    this.resetCapture();
    for (const target of this.targets.values()) {
      target.confirmed = false;
      target.keyAt = 0;
    }
  }

  private send(block: Uint8Array): void {
    const track = this.local?.getAudioTracks()[0];
    const key = this.key;
    if (!key || !track?.enabled || track.muted || track.readyState !== 'live') return;
    const peers = [...this.targets].filter(([, target]) => target.confirmed).map(([id]) => id);
    if (!peers.length) return;
    const plain = word(++this.sequence) + encodeBase64(block);
    this.wire.audio(peers, `V${word(this.generation)}${nip44.encrypt(plain, key)}`);
  }

  private closeCapture(): void {
    this.capture?.close();
    this.capture = undefined;
    this.local = undefined;
  }

  private stopPlayback(peerId: string, remote: Remote): void {
    if (!remote.playback) return;
    remote.playback.close();
    remote.playback = undefined;
    this.wire.stream(peerId, null);
  }
}
