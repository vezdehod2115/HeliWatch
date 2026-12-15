/*
 * trystero 0.26.0 (pin из §2.7 плана).
 *
 * JSON-action `hw` — сообщения комнаты, бинарный `hw-blob` — чанки фото (§4.1).
 * Голос: микрофон уходит MediaStream-треком, вкл/выкл — `sender.replaceTrack`
 * без renegotiation (§4.6). Вся криптография — своя, в identity.ts.
 * Стратегии сигналинга по §4.8: nostr → mqtt → torrent. В 0.26 подпути
 * `trystero/mqtt` и `trystero/torrent` превратились в пустые заглушки,
 * поэтому стратегии берём из пакетов `@trystero-p2p/*` той же версии.
 */

import type { JoinRoom, JoinRoomConfig, JsonValue, MessageAction, Room } from 'trystero';
import { APP_ID } from './protocol';
import { buildRtcConfig } from './ice';
import type { Channel } from './transport';

export type StrategyId = 'nostr' | 'mqtt' | 'torrent';

export const STRATEGIES: readonly StrategyId[] = ['nostr', 'mqtt', 'torrent'];

export const STRATEGY_LABELS: Record<StrategyId, string> = {
  nostr: 'Nostr',
  mqtt: 'MQTT',
  torrent: 'BitTorrent',
};

/**
 * ICE из §4.8: публичные STUN + best-effort TURN Open Relay. Свой TURN и режим
 * «только TURN» приходят из настроек этапа 7 (`net/ice.ts`) и добавляются к
 * этому набору, а не заменяют его.
 */
const ICE_SERVERS: RTCIceServer[] = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun.cloudflare.com:3478',
    ],
  },
  {
    urls: [
      'turn:openrelay.metered.ca:80',
      'turn:openrelay.metered.ca:443',
      'turn:openrelay.metered.ca:443?transport=tcp',
    ],
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

// Trystero выбирает пять стандартных релеев по APP_ID; часть больше не
// обслуживает сигналинг. Оставляем два рабочих из прежнего набора для
// совместимости и добавляем реле разных операторов на стандартном порту WSS.
const NOSTR_RELAYS = [
  'wss://nos.lol',
  'wss://relay.snort.social',
  'wss://relay.nostr.net',
  'wss://nostrcity-club.fly.dev',
  'wss://relay.nostr.blockhenge.com',
];

/** Один набор релеев для хоста, гостя и лобби; TURN берём из текущих настроек. */
function roomConfig(strategy: StrategyId): JoinRoomConfig {
  return {
    appId: APP_ID,
    rtcConfig: buildRtcConfig(ICE_SERVERS),
    relayConfig: {
      warnOnRelayFailure: false,
      ...(strategy === 'nostr' ? { urls: NOSTR_RELAYS } : {}),
    },
  };
}

type StrategyModule = {
  joinRoom: JoinRoom;
  selfId: string;
};

type RelayGetter = () => Record<string, unknown>;

interface MicBinding {
  stream: MediaStream;
  track: MediaStreamTrack;
  connection: RTCPeerConnection;
  /** Кешируется только после точного совпадения track и живёт до отзыва. */
  sender?: RTCRtpSender;
}

function countOpenRelays(getter: RelayGetter | undefined): number {
  if (!getter) {
    return 0;
  }
  try {
    const sockets = getter();
    if (!sockets || typeof sockets !== 'object') {
      return 0;
    }
    return Object.values(sockets).filter((socket) => {
      if (!socket || typeof socket !== 'object') {
        return false;
      }
      const record = socket as { readyState?: unknown; connected?: unknown };
      return record.readyState === 1 || record.connected === true;
    }).length;
  } catch {
    return 0;
  }
}

async function loadStrategy(strategy: StrategyId): Promise<{
  module: StrategyModule;
  getRelaySockets?: RelayGetter;
}> {
  switch (strategy) {
    case 'nostr': {
      const module = (await import('trystero/nostr')) as unknown as StrategyModule & {
        getRelaySockets?: RelayGetter;
      };
      return { module, getRelaySockets: module.getRelaySockets };
    }
    case 'mqtt': {
      const module = (await import('@trystero-p2p/mqtt')) as unknown as StrategyModule & {
        getRelaySockets?: RelayGetter;
      };
      return { module, getRelaySockets: module.getRelaySockets };
    }
    case 'torrent': {
      const module = (await import('@trystero-p2p/torrent')) as unknown as StrategyModule & {
        getRelaySockets?: RelayGetter;
      };
      return { module, getRelaySockets: module.getRelaySockets };
    }
    default: {
      throw new Error(`Неизвестная стратегия сигналинга: ${String(strategy)}`);
    }
  }
}

class TrysteroChannel implements Channel {
  readonly selfId: string;
  readonly strategy: string;
  private onPeerJoinValue: Channel['onPeerJoin'] = null;
  onPeerLeave: ((peerId: string) => void) | null = null;
  onMessage: ((data: unknown, peerId: string) => void) | null = null;
  onBlobMessage: ((data: unknown, peerId: string) => void) | null = null;
  onPeerStream:
    | ((stream: MediaStream, peerId: string, metadata?: unknown) => void)
    | null = null;

  private readonly room: Room;
  private readonly getRelaySockets?: RelayGetter;
  private readonly action: MessageAction<JsonValue>;
  private readonly blobAction: MessageAction<ArrayBuffer>;
  private readonly mics = new Map<string, MicBinding>();
  private readonly screens = new Map<string, { stream: MediaStream; connection: RTCPeerConnection }>();
  private closed = false;

  constructor(
    strategy: StrategyId,
    room: Room,
    selfId: string,
    getRelaySockets?: RelayGetter,
  ) {
    this.strategy = strategy;
    this.room = room;
    this.selfId = selfId;
    this.getRelaySockets = getRelaySockets;

    const action = room.makeAction<JsonValue>('hw');
    this.action = action;
    action.onMessage = (data, context) => {
      if (!this.closed) {
        this.onMessage?.(data, context.peerId);
      }
    };

    const blobAction = room.makeAction<ArrayBuffer>('hw-blob');
    this.blobAction = blobAction;
    blobAction.onMessage = (data, context) => {
      if (!this.closed) {
        this.onBlobMessage?.(data, context.peerId);
      }
    };

    room.onPeerLeave = (peerId) => {
      this.mics.delete(peerId);
      this.screens.delete(peerId);
      if (!this.closed) {
        this.onPeerLeave?.(peerId);
      }
    };
    room.onPeerStream = (stream, peerId, metadata) => {
      if (!this.closed) {
        this.onPeerStream?.(stream, peerId, metadata);
      }
    };
  }

  get onPeerJoin(): Channel['onPeerJoin'] {
    return this.onPeerJoinValue;
  }

  set onPeerJoin(listener: Channel['onPeerJoin']) {
    this.onPeerJoinValue = listener;
    // Trystero 0.26 синхронно повторяет события для уже подключённых пиров.
    // Регистрируем именно теперь: в constructor слушателя Channel ещё нет.
    this.room.onPeerJoin = this.closed ? null : listener;
  }

  send(data: unknown, to?: string): void {
    if (this.closed) {
      return;
    }
    void this.action
      .send(data as JsonValue, to ? { target: to } : undefined)
      .catch((error: unknown) => {
        console.warn('[heliwatch] не удалось отправить сообщение', error);
      });
  }

  sendBlob(data: ArrayBuffer, to?: string): void {
    if (this.closed) {
      return;
    }
    void this.blobAction
      .send(data, to ? { target: to } : undefined)
      .catch((error: unknown) => {
        console.warn('[heliwatch] не удалось отправить чанк фото', error);
      });
  }

  async sendConfirmed(data: unknown, to: string): Promise<void> {
    const peer = this.room.getPeers()[to];
    if (this.closed || !peer) throw new Error('Канал закрыт');
    await this.action.send(data as JsonValue, { target: to });
    if (this.closed || this.room.getPeers()[to] !== peer) throw new Error('Канал изменился');
  }

  async sendBlobConfirmed(data: ArrayBuffer, to: string): Promise<void> {
    const peer = this.room.getPeers()[to];
    if (this.closed || !peer) throw new Error('Канал закрыт');
    await this.blobAction.send(data, { target: to });
    if (this.closed || this.room.getPeers()[to] !== peer) throw new Error('Канал изменился');
  }

  addVoiceStream(stream: MediaStream, peerId: string): void {
    if (this.closed) return;
    const connection = this.peerConnection(peerId);
    const [track, extra] = stream.getAudioTracks();
    if (!connection || !track || extra || track.readyState !== 'live' || stream.getVideoTracks().length > 0) return;
    const previous = this.mics.get(peerId);
    if (previous?.stream === stream && previous.connection === connection) return;
    this.removeVoiceStream(peerId);
    const mic: MicBinding = { stream, track, connection };
    this.mics.set(peerId, mic);
    const onError = (error: unknown) => {
      if (this.mics.get(peerId) !== mic) return;
      this.removeVoiceStream(peerId);
      console.warn('[heliwatch] не удалось добавить микрофон', error);
    };
    try {
      const pending = this.room.addStream(stream, { target: peerId, metadata: { kind: 'voice' } });
      void Promise.all(pending).then(() => {
        // Trystero сперва отправляет metadata, затем добавляет sender. За это
        // время пир мог потерять доступ или переключиться на другой канал.
        if (this.mics.get(peerId) !== mic) {
          this.releaseMic(peerId, mic);
        } else if (this.peerConnection(peerId) === connection && !track.enabled) {
          this.replaceMicTrack(this.micSenderFor(mic), null);
        }
      }).catch(onError);
    } catch (error) {
      onError(error);
    }
  }

  removeVoiceStream(peerId: string): void {
    const mic = this.mics.get(peerId);
    if (!mic) return;
    this.mics.delete(peerId);
    this.releaseMic(peerId, mic);
  }

  setMicMuted(track: MediaStreamTrack, muted: boolean): void {
    if (this.closed) return;
    // Мгновенная тишина даже пока metadata не отправлены и sender ещё нет.
    track.enabled = !muted;
    for (const [peerId, mic] of this.mics) {
      if (mic.track === track && mic.connection === this.peerConnection(peerId)) {
        this.replaceMicTrack(this.micSenderFor(mic), muted ? null : track);
      }
    }
  }

  // ---------- Стрим файла хоста (этап 5) ----------

  addScreenStream(stream: MediaStream, peerId: string): void {
    if (this.closed || stream.getVideoTracks().length === 0) return;
    const connection = this.peerConnection(peerId);
    if (!connection) return;
    const previous = this.screens.get(peerId);
    if (previous?.stream === stream && previous.connection === connection) return;
    if (previous) this.removeScreenStream(previous.stream, peerId);
    const binding = { stream, connection };
    this.screens.set(peerId, binding);
    const onError = (error: unknown) => {
      if (this.screens.get(peerId) !== binding) return;
      this.removeScreenStream(stream, peerId);
      console.warn('[heliwatch] не удалось добавить видеопоток', error);
    };
    try {
      const pending = this.room.addStream(stream, { target: peerId, metadata: { kind: 'screen' } });
      void Promise.all(pending).then(() => {
        // Добавление асинхронно: сняли доступ до прихода sender — повторяем remove.
        if (this.screens.get(peerId)?.stream !== stream && this.peerConnection(peerId) === connection) {
          this.removeScreenFrom(stream, peerId);
        }
      }).catch(onError);
    } catch (error) {
      onError(error);
    }
  }

  removeScreenStream(stream: MediaStream, peerId?: string): void {
    for (const id of peerId === undefined ? this.screens.keys() : [peerId]) {
      const binding = this.screens.get(id);
      if (binding?.stream !== stream) continue;
      this.screens.delete(id);
      if (this.peerConnection(id) === binding.connection) this.removeScreenFrom(stream, id);
    }
  }

  knownPeers(): string[] {
    if (this.closed) {
      return [];
    }
    try {
      return Object.keys(this.room.getPeers());
    } catch {
      return [];
    }
  }

  relayCount(): number {
    return countOpenRelays(this.getRelaySockets);
  }

  leave(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.onPeerJoin = null;
    this.onPeerLeave = null;
    this.onMessage = null;
    this.onBlobMessage = null;
    this.onPeerStream = null;
    for (const peerId of this.mics.keys()) this.removeVoiceStream(peerId);
    this.screens.clear();
    void this.room.leave().catch(() => undefined);
  }

  // ---------- Микрофон ----------

  private micSenderFor(mic: MicBinding): RTCRtpSender | undefined {
    const senders = mic.connection.getSenders();
    // При mute sender.track === null. Допускается только ранее проверенный
    // sender именно этого микрофона; audio дорожка видео не подходит.
    const sender = senders.find((item) => item.track === mic.track) ??
      (mic.sender?.track === null && senders.includes(mic.sender) ? mic.sender : undefined);
    mic.sender = sender;
    return sender;
  }

  private replaceMicTrack(sender: RTCRtpSender | undefined, track: MediaStreamTrack | null): void {
    void sender?.replaceTrack(track).catch((error: unknown) => {
      console.warn('[heliwatch] replaceTrack микрофона не сработал', error);
    });
  }

  private releaseMic(peerId: string, mic: MicBinding): void {
    const next = this.mics.get(peerId);
    // Позднее завершение addStream не должно снимать такой же поток с новой
    // авторизованной привязки или работать по уже заменённому соединению.
    if (this.peerConnection(peerId) !== mic.connection ||
        (next?.connection === mic.connection && next.stream === mic.stream)) return;
    const sender = this.micSenderFor(mic);
    try {
      this.room.removeStream(mic.stream, { target: peerId });
    } catch (error) {
      console.warn('[heliwatch] не удалось убрать микрофон', error);
    }
    // В том числе закрываем sender, у которого уже был поставлен в очередь unmute.
    this.replaceMicTrack(sender, null);
  }

  private removeScreenFrom(stream: MediaStream, peerId: string): void {
    try {
      this.room.removeStream(stream, { target: peerId });
    } catch (error) {
      console.warn('[heliwatch] не удалось убрать видеопоток', error);
    }
  }

  private peerConnection(peerId: string): RTCPeerConnection | undefined {
    try {
      return this.room.getPeers()[peerId];
    } catch {
      return undefined;
    }
  }
}

/** Подключиться к комнате выбранной стратегией. */
export async function connectTrystero(
  strategy: StrategyId,
  code: string,
): Promise<Channel> {
  const { module, getRelaySockets } = await loadStrategy(strategy);
  const room = module.joinRoom(roomConfig(strategy), code);
  return new TrysteroChannel(strategy, room, module.selfId, getRelaySockets);
}
