/*
 * Комната HeliWatch: nonce-аутентификация (§4.2), подписи join/welcome (§4.4),
 * синхронизация состояния (§4.5) и автопереподключение (§4.8).
 *
 * RoomClient не знает ни про сайт, ни про <video>: он принимает/отдаёт
 * PlaybackAction и PlaybackSample, а применяет их UI (RoomScreen). Транспорт —
 * интерфейс Channel, поэтому протокол тестируется в Node фейковым каналом.
 */

import {
  CommandRateLimiter,
  planCorrection,
} from './sync';
import type { Identity } from './identity';
import {
  publicKeyMatchesUserId,
  signEnvelope,
  verifyEnvelope,
  verifyEnvelopeWithUserId,
} from './identity';
import {
  CHAT_MIN_GAP_MS,
  PROTOCOL_VERSION,
  ROOM_LIMIT_DEFAULT,
  ROOM_LIMIT_MAX,
  ROOM_LIMIT_MIN,
  createEnvelope,
  createNonce,
  createUlid,
  isCapabilityData,
  isChatPayload,
  isDmAckPayload,
  isDmMessagePayload,
  isDmOutboxOfferPayload,
  isDmOutboxSyncPayload,
  isEmojiSequence,
  isEnvelope,
  isFriendCard,
  isFriendRequestPayload,
  isHostClaimPayload,
  isHostTransferPayload,
  isImageCancelPayload,
  isImageEndPayload,
  isKickPayload,
  isMuteRequestPayload,
  isNonceFresh,
  isReactionPayload,
  isRelayRoomCode,
  isRoomMetaPayload,
  isStateRefresh,
  isStreamStartData,
  isStreamStopData,
  isTypingPayload,
  isValidState,
  isSiteQualityPreference,
  normalizeSitePlayer,
  normalizeChatText,
  normalizePassword,
  normalizeQueueData,
  normalizeRoomCode,
  normalizeRoomLimit,
  normalizeRoomTitle,
  passwordHash,
  pickSuccessor,
  sampleFromState,
  shouldApplyState,
  signalingRoomId,
  stateFromSample,
  type ByeData,
  type CapabilityData,
  type ChatMessage,
  type DmMessagePayload,
  type Envelope,
  type FriendAcceptPayload,
  type FriendCard,
  type HelloData,
  type HostClaimPayload,
  type HostTransferPayload,
  type ImageScope,
  type JoinData,
  type KickPayload,
  type MemberInfo,
  type MuteRequestPayload,
  type PlaybackAction,
  type PlaybackSample,
  type PlaybackSource,
  type PlaybackState,
  type ProfilePayload,
  type QueueData,
  type QueueItem,
  type ReactionPayload,
  type RoomMeta,
  type RoomMetaPayload,
  type RoomMode,
  type RoomRole,
  type SiteUrlData,
  type StateVersion,
  type StreamStartData,
  type StreamStopData,
  type TypingPayload,
  type WelcomeData,
} from './protocol';
import type { Channel } from './transport';
import {
  ImageReceiver,
  sendImage,
  type BlobTransport,
  type ImageTransferInfo,
  type SendImageResult,
} from './blobs';
import { isRelayImage, readRelayImage, RELAY_MEDIA_VERSION, RelayImageSender } from './relayImages';
import { STRATEGIES, type StrategyId } from './trystero';

type RoomStrategyId = StrategyId | 'relay';
const RELAY_STRATEGIES: readonly RoomStrategyId[] = ['relay'];

export type RoomPhase =
  | 'connecting'
  | 'waiting'
  | 'joined'
  | 'reconnecting'
  | 'unavailable'
  | 'closed'
  | 'error';

/** «Стук»: гость прошёл проверку подписи и ждёт решения хоста (§4.2, этап 6). */
export interface JoinRequestInfo {
  userId: string;
  peerId: string;
  name: string;
  color: string;
  at: number;
}

export type RoomEvent =
  | { type: 'phase'; phase: RoomPhase; message?: string }
  | { type: 'strategy'; strategy: string; relays: number }
  | { type: 'members'; members: MemberInfo[] }
  | {
      type: 'joined';
      meta: RoomMeta;
      members: MemberInfo[];
      hostUserId: string;
      state: PlaybackState;
    }
  | { type: 'meta'; meta: RoomMeta }
  | { type: 'host-changed'; hostUserId: string; epoch: number; self: boolean }
  | { type: 'join-request'; request: JoinRequestInfo }
  | { type: 'join-cancelled'; peerId: string; userId: string }
  | {
      type: 'join-decision';
      accepted: boolean;
      userId: string;
      name: string;
      reason?: string;
    }
  | { type: 'moderation'; action: 'kick' | 'ban'; userId: string; name: string; until?: number }
  | { type: 'kicked'; reason: 'kicked' | 'banned'; by: string; until?: number }
  | { type: 'mute-request'; by: string; name: string }
  | { type: 'state'; state: PlaybackState; receivedAt: number; drift: number | null }
  | { type: 'command'; action: PlaybackAction; from: string }
  | { type: 'correction'; action: PlaybackAction }
  | { type: 'site-url'; url: string }
  | { type: 'queue'; items: QueueItem[]; index: number }
  | { type: 'hint'; message: string | null }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'reaction'; from: string; name: string; emoji: string; x?: number; y?: number }
  | { type: 'typing'; from: string; name: string; on: boolean }
  /** Пир прошёл авторизацию и готов принимать friend- и dm-сообщения (§4.3, этап 7). */
  | { type: 'peer-ready'; peerId: string; userId: string }
  | { type: 'friend-request'; from: string; card: FriendCard; note?: string }
  | { type: 'friend-accepted'; from: string; card: FriendCard }
  | { type: 'friend-removed'; from: string }
  | { type: 'dm'; from: string; payload: DmMessagePayload; envelope: Envelope }
  | { type: 'dm-ack'; from: string; msgId: string }
  | { type: 'dm-outbox'; from: string; messages: Envelope[] }
  | { type: 'dm-outbox-sync'; from: string; ids: string[] }
  | { type: 'image-start'; info: ImageTransferInfo }
  | { type: 'image-progress'; info: ImageTransferInfo }
  | {
      type: 'image';
      id: string;
      from: string;
      name: string;
      color: string;
      mime: string;
      w: number;
      h: number;
      ts: number;
      bytes: Uint8Array;
      scope: ImageScope;
    }
  | { type: 'image-error'; id: string; reason: string; scope?: ImageScope }
  | { type: 'voice-stream'; peerId: string; userId: string | null; stream: MediaStream }
  | { type: 'voice-ended'; peerId: string }
  | {
      type: 'screen-stream';
      peerId: string;
      userId: string | null;
      stream: MediaStream;
    }
  | { type: 'stream-start'; info: StreamStartData }
  | { type: 'stream-stop'; reason: string }
  | { type: 'capability'; capability: CapabilityData }
  | { type: 'peer-left'; peerId: string; userId?: string }
  | { type: 'debug'; peers: number; seq: number; driverId: string | null }
  | { type: 'error'; message: string }
  | { type: 'closed'; reason: string };

export interface RoomClientOptions {
  code: string;
  role: RoomRole;
  mode: RoomMode;
  identity: Identity;
  profile: ProfilePayload;
  /**
   * Второй аргумент — идентификатор trystero-комнаты. Для комнаты с паролем он
   * производный от пароля (§4.8): без пароля гость не найдёт хост в сигналинге.
   */
  connect: (strategy: RoomStrategyId, roomId: string) => Promise<Channel>;
  onEvent: (event: RoomEvent) => void;
  initialUrl?: string;
  now?: () => number;
  /** Таймеры выключаются в тестах, чтобы процесс завершался сразу. */
  autoTimers?: boolean;
  /** Настройки комнаты, которые задаёт хост при создании (этап 6). */
  meta?: Partial<Pick<RoomMeta, 'title' | 'limit' | 'closed' | 'knock'>>;
  /** Пароль комнаты: ключ сигналинга и проверка в join. */
  password?: string | null;
  /** Хост сверяет локальный бан-лист перед входом гостя. */
  isBanned?: (userId: string) => boolean | Promise<boolean>;
}

interface PeerAuth {
  peerId: string;
  userId?: string;
  pub?: JsonWebKey;
  /** Nonce, который пир прислал в своём hello (для подписи welcome). */
  remoteNonce?: string;
  /** Nonce, который мы прислали этому пиру (проверка его join). */
  localNonce?: string;
  localNonceAt?: number;
  localNonceUsed?: boolean;
  joined: boolean;
  /** Прошёл подпись, но ждёт решения хоста («стук»). */
  pending?: boolean;
  /** `peer-ready` уже отправлен: не дублируем при повторных welcome. */
  readyNotified?: boolean;
  syncProbe?: { id?: string; at: number };
  siteDelayMs?: number;
  relayMedia?: boolean;
  profile?: ProfilePayload;
  joinedAt?: number;
  limiter: CommandRateLimiter;
  /** Отдельный лимит текста: реакции, фото и DM не вытесняют текст. */
  textLimiter: CommandRateLimiter;
  socialLimiter: CommandRateLimiter;
}

const MAX_SEEN_IDS = 128;
const CONNECT_CHECK_MS = 8000;
/** Даже с открытым релеем гость не должен вечно ждать приветствия хоста. */
const HOST_DISCOVERY_TIMEOUT_MS = 24_000;
const MONITOR_MS = 4000;
const HEARTBEAT_MS = 5000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60_000;
/** Чат и реакции: 12 сообщений за 5 секунд от одного пира — предел. */
const SOCIAL_MESSAGES_PER_WINDOW = 12;
const SOCIAL_WINDOW_MS = 5000;
/** Пауза между своими сообщениями: защита от случайного даблтапа (§4.7). */
const SELF_CHAT_GAP_MS = CHAT_MIN_GAP_MS;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function validProfile(value: unknown): ProfilePayload | null {
  if (!isRecord(value)) {
    return null;
  }
  const name = typeof value.name === 'string' ? value.name.trim() : '';
  const color = typeof value.color === 'string' ? value.color : '';
  if (name.length < 1 || name.length > 24 || !/^#[0-9a-f]{6}$/i.test(color)) {
    return null;
  }
  const avatarHash =
    typeof value.avatarHash === 'string' && value.avatarHash.length <= 128
      ? value.avatarHash
      : undefined;
  return avatarHash ? { name, color, avatarHash } : { name, color };
}

function validPublicJwk(value: unknown): value is JsonWebKey {
  if (!isRecord(value)) {
    return false;
  }
  return (
    value.kty === 'EC' &&
    value.crv === 'P-256' &&
    typeof value.x === 'string' &&
    value.x.length <= 128 &&
    typeof value.y === 'string' &&
    value.y.length <= 128
  );
}

function validUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) {
    return false;
  }
  return /^(https?|file):\/\//i.test(value);
}

function actionFromMessage(
  type: string,
  data: unknown,
): PlaybackAction | null {
  if (type === 'play') {
    return { kind: 'play' };
  }
  if (type === 'pause') {
    return { kind: 'pause' };
  }
  if (!isRecord(data)) {
    return null;
  }
  if (type === 'seek') {
    const time = typeof data.t === 'number' ? data.t : Number.NaN;
    return Number.isFinite(time) && time >= 0 ? { kind: 'seek', t: time } : null;
  }
  if (type === 'rate') {
    const rate = typeof data.rate === 'number' ? data.rate : Number.NaN;
    return Number.isFinite(rate) && rate >= 0.25 && rate <= 4
      ? { kind: 'rate', rate }
      : null;
  }
  return null;
}

export class RoomClient {
  readonly code: string;
  readonly role: RoomRole;
  readonly selfUserId: string;

  private readonly identity: Identity;
  private readonly profile: ProfilePayload;
  private readonly connect: RoomClientOptions['connect'];
  private readonly emit: (event: RoomEvent) => void;
  private readonly now: () => number;
  private readonly autoTimers: boolean;
  private readonly relayRoom: boolean;
  private readonly strategies: readonly RoomStrategyId[];

  private phaseValue: RoomPhase = 'connecting';
  private channelValue: Channel | null = null;
  private strategyIndex = 0;
  private started = false;
  private stopped = false;
  private meta: RoomMeta;
  private stateValue: PlaybackState;
  private version: StateVersion;
  private stateReceivedAt = 0;
  private hostUserId: string | null = null;
  /** До подписанного welcome хост — только кандидат на данном канале. */
  private hostCandidatePeerId: string | null = null;
  /** Эпоха хоста: растёт при передаче и миграции (§4.5, этап 6). */
  private epochValue = 1;
  private selfPeerId = '';
  private selfJoinedAt = 0;
  private peers = new Map<string, PeerAuth>();
  private members = new Map<string, MemberInfo>();
  /** «Стук»: подпись проверена, ждём решения хоста. */
  private readonly pendingJoins = new Map<string, JoinRequestInfo>();
  private readonly isBanned: (userId: string) => boolean | Promise<boolean>;
  private readonly password: string | null;
  private passwordHashValue = '';
  private seenIds = new Set<string>();
  private queue: Promise<void> = Promise.resolve();
  private signedSends: Promise<void> = Promise.resolve();
  /** Последний снимок очереди для новых гостей и смены хоста. */
  private siteQueue: QueueData | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private monitorTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnects = 0;
  private failedStrategies = 0;
  private joinedOnce = false;
  private hintShown = false;
  private lastLocal: PlaybackSample | null = null;
  private lastLocalAt = 0;
  private lastCorrectionAt = 0;
  /** Микрофон комнаты: переиспользуется при реконнекте без getUserMedia. */
  private voiceStream: MediaStream | null = null;
  private readonly pendingVoice = new Map<string, MediaStream>();
  private micMutedValue = false;
  private lastChatAt = Number.NEGATIVE_INFINITY;
  private lastTypingAt = Number.NEGATIVE_INFINITY;
  private readonly ownTextLimiter = new CommandRateLimiter(SOCIAL_MESSAGES_PER_WINDOW, SOCIAL_WINDOW_MS);
  /** Отменённые пользователем исходящие фото. */
  private readonly cancelledImages = new Set<string>();
  private readonly images: ImageReceiver;
  private readonly relayImages = new RelayImageSender();
  /** Исходящий стрим файла хоста: переживает реконнект, как и микрофон. */
  private screenStream: MediaStream | null = null;
  /** Последний stream-start: его получает и поздно подключившийся зритель. */
  private streamInfo: StreamStartData | null = null;
  private streamActive = false;
  private capability: CapabilityData | null = null;
  /** Поток, пришедший раньше welcome: отдаём зрителю после авторизации. */
  private readonly pendingScreens = new Map<string, MediaStream>();

  constructor(options: RoomClientOptions) {
    const code = normalizeRoomCode(options.code);
    if (!code) {
      throw new Error('Некорректный код комнаты');
    }
    this.code = code;
    this.relayRoom = isRelayRoomCode(code);
    this.strategies = this.relayRoom ? RELAY_STRATEGIES : STRATEGIES;
    this.role = options.role;
    this.identity = options.identity;
    this.selfUserId = options.identity.userId;
    this.profile = options.profile;
    this.connect = options.connect;
    this.emit = options.onEvent;
    this.now = options.now ?? (() => Date.now());
    this.autoTimers = options.autoTimers ?? true;
    this.selfJoinedAt = this.now();
    this.password = normalizePassword(options.password ?? null);
    this.isBanned = options.isBanned ?? (() => false);
    const mode = this.relayRoom && options.mode === 'stream' ? 'site' : options.mode;
    const limit = normalizeRoomLimit(options.meta?.limit, mode);
    this.meta = {
      code,
      title: normalizeRoomTitle(options.meta?.title, code),
      mode,
      limit,
      closed: this.relayRoom || options.meta?.closed === true,
      knock: options.meta?.knock === true,
    };
    if (options.role === 'host') {
      // Хост — авторитет комнаты с самого начала: welcome и проверка join.
      this.hostUserId = this.selfUserId;
    }
    this.stateValue = {
      playing: false,
      t: 0,
      rate: 1,
      src: {
        mode,
        url: mode === 'site' ? options.initialUrl : undefined,
        duration: 0,
      },
      seq: 0,
      by: this.selfUserId,
    };
    this.version = { seq: 0, by: this.selfUserId };
    this.images = new ImageReceiver({
      onStart: (info) => this.emit({ type: 'image-start', info }),
      onProgress: (info) => this.emit({ type: 'image-progress', info }),
      onComplete: (image) => {
        const peer = this.peers.get(image.fromPeer);
        const userId = peer?.userId ?? '';
        const member = userId ? this.members.get(userId) : undefined;
        this.emit({
          type: 'image',
          id: image.id,
          from: userId,
          name: member?.name ?? peer?.profile?.name ?? 'Друг',
          color: member?.color ?? peer?.profile?.color ?? '#6ff0c4',
          mime: image.mime,
          w: image.w,
          h: image.h,
          ts: this.now(),
          bytes: image.bytes,
          scope: image.scope,
        });
      },
      onError: ({ id, reason, scope }) =>
        this.emit({ type: 'image-error', id, reason, scope }),
      onReject: (id, peerId, reason) => this.send('image-cancel', { id, reason }, peerId),
    });
  }

  // ---------- Публичное состояние ----------

  get phase(): RoomPhase {
    return this.phaseValue;
  }

  get playback(): PlaybackState {
    return this.stateValue;
  }

  get hostId(): string | null {
    return this.hostUserId;
  }

  /** Текущий хост — это я. После миграции роль меняется на лету (§4.5). */
  get selfIsHost(): boolean {
    return this.hostUserId !== null && this.hostUserId === this.selfUserId;
  }

  /** Эпоха хоста: защищает от «двух хостов» после передачи и ухода. */
  get epoch(): number {
    return this.epochValue;
  }

  get roomMeta(): RoomMeta {
    return this.meta;
  }

  get memberCount(): number {
    return this.memberList.length;
  }

  get joinRequests(): JoinRequestInfo[] {
    return [...this.pendingJoins.values()];
  }

  get peerCount(): number {
    return this.peers.size;
  }

  get memberList(): MemberInfo[] {
    const self: MemberInfo = {
      userId: this.selfUserId,
      peerId: this.selfPeerId,
      name: this.profile.name,
      color: this.profile.color,
      avatarHash: this.profile.avatarHash,
      joinedAt: this.selfJoinedAt,
      host: this.selfIsHost,
    };
    const all = [self, ...this.members.values()].filter(
      (member, index, list) => list.findIndex((item) => item.userId === member.userId) === index,
    );
    return all.sort((left, right) => {
      if (left.host !== right.host) {
        return left.host ? -1 : 1;
      }
      return left.joinedAt - right.joinedAt;
    });
  }

  /** Идёт ли раздача файла с этого устройства (режим B, этап 5). */
  get streaming(): boolean {
    return this.streamActive;
  }

  get lastStreamInfo(): StreamStartData | null {
    return this.streamInfo;
  }

  // ---------- Запуск и остановка ----------

  async start(): Promise<void> {
    if (this.started || this.stopped) return;
    this.started = true;
    if (this.password) {
      // Хеш нужен и хосту (проверка join), и гостю (поле pwHash в join).
      this.passwordHashValue = await passwordHash(this.code, this.password);
    }
    await this.openChannel();
    if (!this.stopped) this.startTimers();
  }

  async retryConnection(): Promise<void> {
    if (this.stopped || this.phaseValue !== 'unavailable') return;
    this.strategyIndex = 0;
    this.failedStrategies = 0;
    this.reconnects = 0;
    await this.openChannel();
    if (!this.stopped) this.startTimers();
  }

  stop(reason: 'left' | 'host-left' = 'left'): Promise<void> {
    return this.leaveRoom(reason);
  }

  private async leaveRoom(reason: 'left' | 'host-left' | 'closed'): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.voiceStream) this.detachVoice(this.voiceStream);
    this.stopped = true;
    this.clearTimers();
    if (this.channelValue && this.phaseValue !== 'closed' && this.phaseValue !== 'error') {
      const bye: ByeData = { reason };
      const envelope = createEnvelope('bye', bye, this.selfUserId, this.code, {
        now: this.now(),
      });
      this.sendOnChannel(envelope);
      // Даём транспорту пару миллисекунд, чтобы bye ушёл до leave().
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    this.images.dispose();
    this.voiceStream = null;
    this.screenStream = null;
    this.streamActive = false;
    this.streamInfo = null;
    this.resetPeerState();
    this.setPhase('closed');
    this.emit({ type: 'closed', reason });
  }

  /** Дождаться обработки всех входящих сообщений (для тестов). */
  async whenIdle(): Promise<void> {
    await this.queue;
  }

  // ---------- Действия пользователя ----------

  /**
   * Пользователь нажал play/pause/seek/rate: состояние двигает seq и рассылает
   * команду для мгновенного применения у остальных.
   */
  publishAction(action: PlaybackAction, sample: PlaybackSample): void {
    if (!this.canControl()) {
      return;
    }
    sample = { ...sample, rate: action.kind === 'rate' ? action.rate ?? this.stateValue.rate : this.stateValue.rate };
    this.setLocalPlayback(this.sourceWithDuration(sample), sample);
    // Сначала назначаем driver'а на принимающей стороне, затем отправляем действие.
    this.sendState();
    this.sendCommand(action);
    this.emitDebug();
  }

  /** «Синхронизировать ко мне»: стать driver'ом и разослать своё состояние. */
  takeover(sample: PlaybackSample): void {
    if (!this.canControl()) {
      return;
    }
    this.setLocalPlayback(this.sourceWithDuration(sample), { ...sample, rate: this.stateValue.rate });
    this.sendState();
    this.emitDebug();
  }

  /** Попросить driver'а прислать актуальное состояние. */
  requestResync(): void {
    if (!this.canPublish()) {
      return;
    }
    const driver = this.peerForUser(this.stateValue.by);
    if (this.meta.mode === 'site' && driver) this.probeSite(driver);
    else this.send('resync', {});
  }

  private probeSite(peer: PeerAuth): void {
    const at = this.now();
    const id = createUlid(at);
    peer.syncProbe = { id, at };
    this.send('resync', { to: peer.userId }, peer.peerId, id);
  }

  /** Смена источника (URL сайта или выбранный файл). */
  publishSource(source: PlaybackSource, sample: PlaybackSample): void {
    if (!this.canControl()) {
      return;
    }
    if (source.mode === 'site') sample = { ...sample, rate: this.stateValue.rate };
    this.setLocalPlayback({ ...source, duration: sample.duration || source.duration }, sample);
    this.sendState();
    this.emitDebug();
  }

  /** Хост сменил URL сайта: state + отдельное сообщение site-url. */
  publishSiteUrl(url: string, sample?: PlaybackSample): void {
    if (!this.selfIsHost || this.meta.mode !== 'site' || !this.canControl() || !validUrl(url) ||
        url === this.stateValue.src.url) {
      return;
    }
    this.sendSiteUrl(url, sample);
  }

  /** Share the host's selected iframe route so each guest attaches to the same player. */
  publishSitePlayer(player: unknown): boolean {
    if (!this.selfIsHost || this.meta.mode !== 'site' || !this.canPublish()) return false;
    const normalized = normalizeSitePlayer(player);
    if (!normalized) return false;
    if (JSON.stringify(this.stateValue.src.player ?? null) === JSON.stringify(normalized)) return true;
    const sample = sampleFromState(this.stateValue, this.stateReceivedAt, this.now());
    this.setLocalPlayback({ ...this.stateValue.src, player: normalized }, sample);
    this.sendState();
    this.emitDebug();
    return true;
  }

  /** Quality shares the source lifecycle and welcome/resync without reloading it. */
  publishSiteQuality(quality: PlaybackSource['quality']): boolean {
    if (!this.selfIsHost || this.meta.mode !== 'site' || !this.canPublish() ||
      !isSiteQualityPreference(quality)) return false;
    if (this.stateValue.src.quality === quality) return true;
    const sample = sampleFromState(this.stateValue, this.stateReceivedAt, this.now());
    this.setLocalPlayback({ ...this.stateValue.src, quality }, sample);
    this.sendState();
    this.emit({ type: 'state', state: this.stateValue, receivedAt: this.stateReceivedAt, drift: null });
    return true;
  }

  /** Хост обновил очередь видео: гости видят те же названия и индекс. */
  publishQueue(items: QueueItem[], index: number): boolean {
    if (!this.selfIsHost || this.meta.mode !== 'site' || this.stopped) {
      return false;
    }
    const data = normalizeQueueData({ items, index });
    if (!data) {
      return false;
    }
    this.setSiteQueue(data);
    this.broadcastSiteQueue();
    return true;
  }

  /** Переход к элементу очереди не наследует время и длительность старого видео. */
  selectQueueItem(index: number): QueueItem | null {
    if (!this.selfIsHost || this.meta.mode !== 'site' || !this.canPublish()) {
      return null;
    }
    const queue = this.siteQueue;
    const item = queue?.items[index];
    if (!queue || !item) {
      return null;
    }
    this.sendSiteUrl(item.url, undefined, item.player);
    this.publishQueue(queue.items, index);
    return item;
  }

  /** Убираем запущенный ролик только после подтверждения воспроизведения хостом. */
  confirmQueuePlayback(): boolean {
    if (!this.selfIsHost || this.meta.mode !== 'site' || !this.canPublish() || !this.stateValue.playing) {
      return false;
    }
    const queue = this.siteQueue;
    const source = this.stateValue.src;
    const index = queue?.items.findIndex((item) => item.url === source.url &&
      JSON.stringify(item.player ?? []) === JSON.stringify(source.player ?? [])) ?? -1;
    if (!queue || index < 0) return false;
    return this.publishQueue(queue.items.filter((_, itemIndex) => itemIndex !== index), 0);
  }

  private sendSiteUrl(url: string, sample?: PlaybackSample, player?: PlaybackSource['player']): void {
    this.setLocalPlayback(
      { mode: 'site', url, duration: sample?.duration ?? 0, ...(player !== undefined ? { player } : {}) },
      { ...(sample ?? { playing: false, time: 0, duration: 0 }), rate: this.stateValue.rate },
    );
    if (!sample) this.lastLocal = null;
    this.lastCorrectionAt = 0;
    const data: SiteUrlData = { url };
    this.sendState();
    this.send('site-url', data);
  }

  private setLocalPlayback(source: PlaybackSource, sample: PlaybackSample): void {
    const seq = this.stateValue.seq + 1;
    this.stateValue = stateFromSample(sample, source, seq, this.selfUserId);
    this.version = { seq, by: this.selfUserId };
    this.lastLocal = sample;
    this.lastLocalAt = this.stateReceivedAt = this.now();
  }

  private setSiteQueue(data: QueueData): void {
    this.siteQueue = data;
    this.emit({ type: 'queue', ...data });
  }

  private broadcastSiteQueue(): void {
    if (!this.siteQueue || !this.selfIsHost || this.meta.mode !== 'site' || !this.canPublish()) {
      return;
    }
    for (const peer of this.peers.values()) {
      if (peer.joined && peer.readyNotified) {
        this.send('queue', this.siteQueue, peer.peerId);
      }
    }
  }

  // ---------- Модерация и настройки комнаты (этап 6) ----------

  /** Хост меняет название, лимит, закрытость и «стук»; сообщение подписано. */
  updateRoomMeta(patch: RoomMetaPayload): boolean {
    if (!this.selfIsHost || !this.canPublish() || !isRoomMetaPayload(patch)) {
      return false;
    }
    const limit =
      patch.limit !== undefined
        ? Math.max(this.memberCount, normalizeRoomLimit(patch.limit, this.meta.mode))
        : this.meta.limit;
    const next: RoomMetaPayload = {
      title: patch.title !== undefined ? normalizeRoomTitle(patch.title, this.code) : undefined,
      limit,
      closed: this.relayRoom || (patch.closed ?? this.meta.closed),
      knock: patch.knock ?? this.meta.knock,
    };
    this.meta = {
      ...this.meta,
      title: next.title ?? this.meta.title,
      limit,
      closed: next.closed === true,
      knock: next.knock === true,
    };
    void this.sendSigned('room-meta', next);
    this.emit({ type: 'meta', meta: this.meta });
    this.emitMembers();
    return true;
  }

  /** Принять «стук»: гость получает welcome и появляется в составе. */
  acceptJoin(userId: string): boolean {
    if (!this.selfIsHost) {
      return false;
    }
    const entry = [...this.pendingJoins.values()].find((item) => item.userId === userId);
    if (!entry) {
      return false;
    }
    const peer = this.peers.get(entry.peerId);
    const profile = peer?.profile;
    if (!peer || !profile || !peer.pending || !peer.localNonceUsed) {
      this.cancelJoinRequest(entry.peerId);
      return false;
    }
    const reason = this.joinCapacityReason(userId, entry.peerId);
    if (reason) {
      this.denyJoin(userId, reason);
      return false;
    }
    // Nonce проверяется при получении запроса, а не пока хост читает уведомление.
    this.send('join-accept', {}, entry.peerId);
    this.pendingJoins.delete(entry.peerId);
    void this.admitJoin(peer, profile);
    this.emit({ type: 'join-decision', accepted: true, userId, name: entry.name });
    return true;
  }

  /** Отклонить «стук»: гость видит понятную ошибку, а не пустое ожидание. */
  denyJoin(userId: string, reason = 'knock-denied'): boolean {
    if (!this.selfIsHost) {
      return false;
    }
    const entry = [...this.pendingJoins.values()].find((item) => item.userId === userId);
    if (!entry) {
      return false;
    }
    this.send('join-deny', { reason }, entry.peerId);
    const peer = this.peers.get(entry.peerId);
    if (peer) {
      peer.pending = false;
    }
    this.pendingJoins.delete(entry.peerId);
    this.emit({ type: 'join-decision', accepted: false, userId, name: entry.name, reason });
    return true;
  }

  /** Кик: подписанное сообщение всем, участник исчезает из состава. */
  kick(userId: string, reason = 'host-kick'): boolean {
    return this.removeMember(userId, 'kick', { target: userId, reason });
  }

  /** Бан: подписанное сообщение + срок; хост ещё и пишет его в бан-лист. */
  ban(userId: string, reason = 'host-ban', until?: number): boolean {
    const payload: KickPayload = until !== undefined ? { target: userId, reason, until } : { target: userId, reason };
    return this.removeMember(userId, 'ban', payload, until);
  }

  private removeMember(
    userId: string,
    type: 'kick' | 'ban',
    payload: KickPayload,
    until?: number,
  ): boolean {
    if (!this.selfIsHost || !this.canPublish()) {
      return false;
    }
    const member = this.members.get(userId);
    if (!member) return false;
    // Revoke media immediately, but still send the signed notice to the excluded user.
    void this.sendSigned(type, payload, undefined, this.relayRoom ? member.peerId : undefined);
    this.members.delete(userId);
    this.peers.delete(member.peerId);
    this.clearPeerMedia(member.peerId, true);
    this.emit({
      type: 'moderation',
      action: type === 'ban' ? 'ban' : 'kick',
      userId,
      name: member.name,
      until,
    });
    this.emitMembers();
    this.broadcastWelcome();
    this.emit({ type: 'peer-left', peerId: member.peerId, userId });
    this.emitDebug();
    return true;
  }

  /** Попросить участника выключить микрофон (best effort, без подписи). */
  requestMute(userId: string): boolean {
    if (!this.selfIsHost || !this.canPublish()) {
      return false;
    }
    const peer = this.peerForUser(userId);
    if (!peer) {
      return false;
    }
    const payload: MuteRequestPayload = { target: userId };
    this.send('mute-request', payload, peer.peerId);
    return true;
  }

  /** Передать хост другому участнику (только A/C, подписанный host-transfer). */
  transferHost(userId: string): boolean {
    if (!this.selfIsHost || !this.canPublish() || this.meta.mode === 'stream' || !this.peerForUser(userId)) {
      return false;
    }
    const epoch = this.epochValue + 1;
    const payload: HostTransferPayload = { target: userId, epoch };
    void this.sendSigned('host-transfer', payload);
    this.epochValue = epoch;
    this.hostUserId = userId;
    this.clearJoinRequests();
    this.emit({
      type: 'host-changed',
      hostUserId: userId,
      epoch,
      self: false,
    });
    this.emitMembers();
    this.emitDebug();
    return true;
  }

  /** Закрыть комнату для всех и дать сообщению bye уйти перед leave(). */
  closeRoom(): void {
    if (!this.selfIsHost || !this.canPublish()) return;
    this.meta = { ...this.meta, closed: true };
    this.emit({ type: 'meta', meta: this.meta });
    void this.leaveRoom('closed');
  }

  private peerForUser(userId: string): PeerAuth | null {
    for (const peer of this.peers.values()) {
      if (peer.readyNotified && peer.userId === userId) return peer;
    }
    return null;
  }

  // ---------- Стрим файла хоста (этап 5) ----------

  /** Подключить исходящий видеопоток. Поздние зрители получат его сами. */
  attachScreen(stream: MediaStream): void {
    if (this.stopped || this.relayRoom) return;
    if (this.screenStream && this.screenStream !== stream) this.detachScreen();
    this.screenStream = stream;
    for (const peer of this.peers.values()) {
      if (peer.readyNotified) this.channelValue?.addScreenStream?.(stream, peer.peerId);
    }
  }

  /** Остановить раздачу на транспорте, не трогая сами треки. */
  detachScreen(): void {
    const stream = this.screenStream;
    this.screenStream = null;
    if (stream) {
      this.channelValue?.removeScreenStream?.(stream);
    }
  }

  /** `stream-start`: хост начал раздавать файл (только режим B). */
  publishStreamStart(info: StreamStartData): void {
    if (
      !this.selfIsHost ||
      this.meta.mode !== 'stream' ||
      !this.canControl() ||
      !isStreamStartData(info)
    ) {
      return;
    }
    this.streamInfo = info;
    this.streamActive = true;
    this.send('stream-start', info);
  }

  /** `stream-stop`: раздача окончена; у зрителей гаснет картинка. */
  publishStreamStop(reason: StreamStopData['reason'] = 'host-stop'): void {
    if (!this.selfIsHost || !this.canPublish()) {
      return;
    }
    const wasActive = this.streamActive;
    this.streamActive = false;
    this.streamInfo = null;
    if (wasActive) {
      const data: StreamStopData = { reason };
      this.send('stream-stop', data);
    }
  }

  /** `capability`: честно сообщаем, умеет ли устройство захватывать видео. */
  publishCapability(capability: CapabilityData): void {
    if (!this.selfIsHost || this.meta.mode !== 'stream' || !this.canPublish()) {
      return;
    }
    if (!isCapabilityData(capability)) {
      return;
    }
    this.capability = capability;
    this.send('capability', capability);
  }

  /** После паузы timeupdate может больше не прийти. Сохраняем точный кадр без смены ведущего. */
  confirmSitePause(sample: PlaybackSample): void {
    if (!this.canControl() || this.meta.mode !== 'site' || this.stateValue.playing || sample.playing) return;
    const previous = this.stateValue.t;
    this.checkCorrection(sample);
    if (this.stateValue.by === this.selfUserId && Math.abs(previous - this.stateValue.t) > 0.01) {
      this.sendState();
    }
  }

  /** Отметить локальное воспроизведение и, если нужно, скорректировать. */
  checkCorrection(sample: PlaybackSample): void {
    if (!this.canControl()) return;
    this.lastLocal = sample;
    this.lastLocalAt = this.now();
    if (this.stateValue.by === this.selfUserId) {
      // Heartbeat/resync должны отражать плеер (в т. ч. после буферизации), а
      // не позицию последнего явного play/seek. Версию при семплировании не меняем.
      this.stateValue = stateFromSample({ ...sample, rate: this.stateValue.rate },
        this.sourceWithDuration(sample), this.stateValue.seq, this.selfUserId);
      this.stateReceivedAt = this.lastLocalAt;
    }
    this.applyCorrection();
  }

  // ---------- Чат, реакции, фото (§4.3, §4.7) ----------

  /**
   * Отправить сообщение в чат комнаты. Возвращает готовую запись для UI или
   * null, если текст пустой/слишком частый. Своё сообщение не ждёт сети.
   */
  sendChat(raw: string, replyTo?: string): ChatMessage | null {
    const text = normalizeChatText(raw);
    if (!text || !this.canPublish()) return null;
    const payload = replyTo !== undefined ? { text, replyTo } : { text };
    if (!isChatPayload(payload)) return null;
    const now = this.now();
    if (now - this.lastChatAt < SELF_CHAT_GAP_MS || !this.ownTextLimiter.allow(now)) {
      return null;
    }
    this.lastChatAt = now;
    const id = createUlid(now);
    const envelope = createEnvelope('room-chat', payload, this.selfUserId, this.code, { id, now });
    this.sendToReadyPeers(envelope);
    return {
      id,
      from: this.selfUserId,
      name: this.profile.name,
      color: this.profile.color,
      ts: now,
      kind: 'text',
      text,
      replyTo,
      self: true,
    };
  }

  /** Реакция: одиночный эмодзи, опционально с координатами на видео. */
  sendReaction(emoji: string, position?: { x: number; y: number }): ReactionPayload | null {
    if (!isEmojiSequence(emoji) || !this.canPublish()) {
      return null;
    }
    const payload: ReactionPayload = { emoji };
    if (position) {
      payload.x = Math.min(1, Math.max(0, position.x));
      payload.y = Math.min(1, Math.max(0, position.y));
    }
    this.sendToReadyPeers(createEnvelope('reaction', payload, this.selfUserId, this.code, { now: this.now() }));
    return payload;
  }

  /** «Печатает…»: не чаще одного сообщения в 1.5 с, чтобы не грузить канал. */
  sendTyping(on: boolean): void {
    if (!this.canPublish()) {
      return;
    }
    const now = this.now();
    if (on && now - this.lastTypingAt < 1500) {
      return;
    }
    if (on) this.lastTypingAt = now;
    const payload: TypingPayload = { on };
    this.sendToReadyPeers(createEnvelope('typing', payload, this.selfUserId, this.code, { now }));
  }

  /**
   * Отправить фото с прогрессом и отменой. Возвращает объект с `cancel()`:
   * UI показывает прогресс, а пользователь может прервать передачу.
   */
  sendImage(
    input: { bytes: Uint8Array; mime: string; w: number; h: number },
    handlers: {
      onProgress?: (sent: number, total: number) => void;
      scope?: ImageScope;
      /** peerId получателя; без него — всем пирам. */
      to?: string;
      /** Reuse the local message reserved while the photo is being prepared. */
      id?: string;
    } = {},
  ): { id: string; cancel: () => void; done: Promise<SendImageResult> } {
    const id = handlers.id ?? createUlid(this.now());
    if (!this.canPublish()) return this.rejectImage(id, 'Комната не готова');
    if (this.relayRoom) return this.sendRelayImage(id, input, handlers);
    const directRecipients = [...this.peers.values()].filter(
      (peer) => peer.readyNotified && (!handlers.to || peer.peerId === handlers.to) && this.isCurrentPeer(peer),
    );
    if (directRecipients.length === 0) return this.rejectImage(id, 'Нет допущенных получателей фото');
    const directPeerIds = directRecipients.map((peer) => peer.peerId);
    const done = sendImage({
      transport: this.blobTransport(directPeerIds),
      id,
      bytes: input.bytes,
      mime: input.mime,
      w: input.w,
      h: input.h,
      scope: handlers.scope ?? 'chat',
      to: handlers.to,
      isCancelled: () => this.cancelledImages.has(id) || this.stopped,
      onProgress: handlers.onProgress,
    }).then((result) => {
      this.cancelledImages.delete(id);
      if (!result.ok && !result.cancelled) {
        this.emit({ type: 'image-error', id, reason: result.error ?? 'send-failed' });
      }
      return result;
    });
    return {
      id,
      cancel: () => {
        this.cancelledImages.add(id);
      },
      done,
    };
  }

  private rejectImage(id: string, error: string) {
    return {
      id,
      cancel: () => undefined,
      done: Promise.resolve({ ok: false, cancelled: false, chunks: 0, error }),
    };
  }

  private sendRelayImage(
    id: string,
    photo: { bytes: Uint8Array; mime: string; w: number; h: number },
    handlers: { onProgress?: (sent: number, total: number) => void; scope?: ImageScope; to?: string },
  ) {
    const channel = this.channelValue;
    if (!channel?.sendBulk) return this.rejectImage(id, 'Передача фото через реле недоступна');
    const peers = [...this.peers.values()].filter((peer) => peer.readyNotified && (!handlers.to || peer.peerId === handlers.to));
    if (handlers.to && !peers.length) return this.rejectImage(id, 'Получатель не в комнате');
    if (peers.some((peer) => !peer.relayMedia)) {
      return this.rejectImage(id, 'Для фото через реле участникам нужно обновить HeliWatch');
    }
    const done = this.relayImages.send({
      id, photo, scope: handlers.scope ?? 'chat', recipients: peers.map((peer) => peer.peerId),
      isCurrent: (peerId) => this.channelValue === channel && this.canPublish() &&
        this.peers.get(peerId)?.readyNotified === true,
      send: (peerId, payload, isPending) => channel.sendBulk!(createEnvelope('relay-image', payload,
        this.selfUserId, this.code, { to: peerId, now: this.now() }), peerId, isPending),
      onProgress: handlers.onProgress,
    });
    return { id, done, cancel: () => this.relayImages.cancel(id) };
  }

  /** Отменить своё исходящее фото (кнопка «Отмена» в интерфейсе). */
  cancelImage(id: string): void {
    if (this.relayRoom) this.relayImages.cancel(id);
    else this.cancelledImages.add(id);
  }

  // ---------- Друзья и личные сообщения (этап 7) ----------

  /** Есть ли авторизованный пир с этим userId: DM можно доставить сразу. */
  hasPeer(userId: string): boolean {
    return this.peerForUser(userId) !== null;
  }

  /** peerId авторизованного пира — DM-сервису для адресной отправки. */
  peerIdFor(userId: string): string | null {
    return this.peerForUser(userId)?.peerId ?? null;
  }

  /**
   * Подписанный конверт друга или лички (§4.4). Возвращается, даже если пира
   * нет: вызывающий положит его в outbox и доставит при встрече.
   */
  async createSigned(
    type: string,
    data: unknown,
    toUserId: string,
  ): Promise<Envelope | null> {
    const envelope = createEnvelope(type, data, this.selfUserId, this.code, {
      to: toUserId,
      now: this.now(),
    });
    try {
      envelope.sig = await signEnvelope(envelope, this.identity.privateJwk);
    } catch (error) {
      this.emit({
        type: 'error',
        message: `Не удалось подписать ${type}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
      return null;
    }
    return envelope;
  }

  /** Отправить готовый конверт: конкретному другу или всем пирам. */
  sendEnvelope(envelope: Envelope, toUserId?: string): boolean {
    if (!this.channelValue) {
      return false;
    }
    if (toUserId === undefined) {
      this.sendOnChannel(envelope);
      return true;
    }
    const peerId = this.peerIdFor(toUserId);
    if (!peerId) {
      return false;
    }
    this.channelValue.send(envelope, peerId);
    return true;
  }

  /** Неподписанное служебное сообщение: dm-ack, dm-outbox-sync/offer. */
  sendJson(type: string, data: unknown, toUserId?: string): boolean {
    if (!this.channelValue || !toUserId) {
      return false;
    }
    const peerId = this.peerIdFor(toUserId);
    if (!peerId) {
      return false;
    }
    this.send(type, data, peerId);
    return true;
  }

  // ---------- Голос (§4.6) ----------

  /**
   * Подключить микрофон. Вызывается один раз при включении голоса; дальше
   * mute/unmute идут через replaceTrack и не требуют renegotiation.
   */
  attachVoice(stream: MediaStream): void {
    if (this.stopped || this.voiceStream === stream) return;
    const tracks = stream.getAudioTracks();
    if (tracks.length === 0) return;
    if (this.voiceStream) this.detachVoice(this.voiceStream);
    this.voiceStream = stream;
    for (const track of tracks) track.enabled = !this.micMutedValue;
    for (const peer of this.peers.values()) {
      if (peer.readyNotified && (!this.relayRoom || peer.relayMedia)) {
        this.channelValue?.addVoiceStream?.(stream, peer.peerId);
      }
    }
  }

  /** Старый асинхронный stop не должен снять уже заменённый поток. */
  detachVoice(stream: MediaStream): void {
    if (this.voiceStream !== stream) return;
    this.voiceStream = null;
    for (const peer of this.peers.values()) {
      if (peer.readyNotified) this.channelValue?.removeVoiceStream?.(peer.peerId);
    }
  }

  get voiceAttached(): boolean {
    return this.voiceStream !== null;
  }

  setMicMuted(muted: boolean): void {
    this.micMutedValue = muted;
    for (const track of this.voiceStream?.getAudioTracks() ?? []) {
      track.enabled = !muted;
      this.channelValue?.setMicMuted?.(track, muted);
    }
  }

  get micMuted(): boolean {
    return this.micMutedValue;
  }

  // ---------- Канал и стратегии ----------

  private async openChannel(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.resetPeerState();
    const strategy = this.strategies[this.strategyIndex]!;
    this.hintShown = false;
    this.emit({ type: 'hint', message: null });
    this.setPhase(this.selfIsHost ? 'waiting' : 'connecting');
    this.emit({ type: 'strategy', strategy, relays: 0 });
    let channel: Channel;
    try {
      // Комната с паролем живёт в другом trystero-roomId (§4.8): код без
      // пароля в сигналинге бесполезен.
      const roomId = await signalingRoomId(this.code, this.password);
      if (this.stopped) return;
      channel = await this.connect(strategy, roomId);
    } catch (error) {
      if (this.stopped) return;
      console.warn(`[heliwatch] сигналинг ${strategy} недоступен`, error);
      this.scheduleReconnect(true);
      return;
    }
    if (this.stopped) {
      channel.leave();
      return;
    }
    this.channelValue = channel;
    this.selfPeerId = channel.selfId;
    this.bindChannel(channel);
    this.emit({ type: 'strategy', strategy: channel.strategy, relays: channel.relayCount() });
    this.emitMembers();
    this.armConnectCheck();
    if (this.selfIsHost) this.setPhase('joined');
    this.emitDebug();
  }

  private bindChannel(channel: Channel): void {
    const current = () => !this.stopped && this.channelValue === channel;
    channel.onPeerLeave = (peerId) => {
      if (current()) this.handlePeerLeave(peerId);
    };
    channel.onMessage = (data, peerId) => {
      if (!current()) return;
      const source = this.peers.get(peerId);
      this.queue = this.queue
        .then(() => {
          const peer = this.peers.get(peerId);
          if (current() && peer && (!source || source === peer)) {
            return this.handleMessage(data, peer);
          }
        })
        .catch((error: unknown) => {
          console.warn('[heliwatch] ошибка обработки сообщения', error);
        });
    };
    channel.onBlobMessage = (data, peerId) => {
      if (!current()) return;
      const source = this.peers.get(peerId);
      // Чанки идут через ту же очередь, что и JSON: сначала image-start.
      this.queue = this.queue
        .then(() => {
          if (current() && source?.joined && this.isCurrentPeer(source)) {
            this.images.frame(peerId, data);
          }
        })
        .catch((error: unknown) => {
          console.warn('[heliwatch] ошибка приёма чанка фото', error);
        });
    };
    channel.onPeerVoiceEnd = (peerId) => {
      if (current() && this.peers.get(peerId)?.readyNotified) this.emit({ type: 'voice-ended', peerId });
    };
    channel.onPeerStream = (stream, peerId, metadata) => {
      if (!current()) return;
      const peer = this.peers.get(peerId);
      if (this.relayRoom && (!peer?.readyNotified || !peer.relayMedia)) return;
      if (!peer && !channel.knownPeers().includes(peerId)) return;
      const meta = isRecord(metadata) ? metadata : null;
      const hasVideo = stream.getVideoTracks().length > 0;
      if (meta?.kind === 'screen' || (meta?.kind !== 'voice' && hasVideo)) {
        if (!hasVideo || this.selfIsHost || (peer?.userId && this.hostUserId && peer.userId !== this.hostUserId)) return;
        if (peer?.userId && peer.readyNotified && peer.userId === this.hostUserId) {
          this.emit({ type: 'screen-stream', peerId, userId: peer.userId, stream });
        } else {
          this.pendingScreens.set(peerId, stream);
        }
        return;
      }
      if (hasVideo || stream.getAudioTracks().length === 0 || (meta?.kind != null && meta.kind !== 'voice')) return;
      if (peer?.userId && peer.readyNotified) {
        this.emit({ type: 'voice-stream', peerId, userId: peer.userId, stream });
      } else {
        // Metadata и RTP могут обогнать welcome. До проверки состава не играем.
        this.pendingVoice.set(peerId, stream);
      }
    };
    channel.onPeerJoin = (peerId) => {
      if (current()) this.handlePeerJoin(peerId);
    };
    // Поддержка адаптеров без синхронного replay уже известных пиров.
    for (const peerId of channel.knownPeers()) {
      if (current() && !this.peers.has(peerId)) this.handlePeerJoin(peerId);
    }
  }

  private disposeChannel(): void {
    const channel = this.channelValue;
    this.channelValue = null;
    if (channel) {
      channel.onPeerJoin = null;
      channel.onPeerLeave = null;
      channel.onMessage = null;
      channel.onBlobMessage = null;
      channel.onPeerStream = null;
      channel.onPeerVoiceEnd = null;
      channel.leave();
    }
  }

  private armConnectCheck(elapsedMs = 0): void {
    if (!this.autoTimers || this.stopped || this.reconnectTimer) return;
    this.clearConnectCheck();
    this.connectCheckTimer = setTimeout(() => {
      this.connectCheckTimer = null;
      const channel = this.channelValue;
      if (this.stopped || !channel) return;
      const peers = channel.knownPeers().length;
      const waitedMs = elapsedMs + CONNECT_CHECK_MS;
      const searching = this.phaseValue === 'connecting';
      // Открытый сокет или связь с другим гостем не означают, что найден хост.
      // Дедлайн не применяется к пустой комнате хоста и гостю, который уже стучится.
      if ((peers === 0 && channel.relayCount() === 0) ||
          (searching && waitedMs >= HOST_DISCOVERY_TIMEOUT_MS)) {
        this.scheduleReconnect(true);
        return;
      }
      if (!this.hintShown && (searching || (this.selfIsHost && peers === 0))) {
        this.hintShown = true;
        this.emit({ type: 'hint', message: this.selfIsHost ? 'В комнате пока нет других участников.' : this.noHostHint() });
      }
      this.armConnectCheck(searching ? waitedMs : 0);
    }, CONNECT_CHECK_MS);
  }

  private noHostHint(): string {
    const details = this.password ? 'код, пароль и интернет-соединение' : 'код комнаты и интернет-соединение';
    return `Хост не ответил. Убедитесь, что он остаётся в комнате, и проверьте ${details}.`;
  }

  private startTimers(): void {
    if (!this.autoTimers) {
      return;
    }
    this.monitorTimer = setInterval(() => this.monitor(), MONITOR_MS);
    this.heartbeatTimer = setInterval(() => this.heartbeat(), HEARTBEAT_MS);
  }

  private monitor(): void {
    if (this.stopped || !this.channelValue) {
      return;
    }
    this.emit({
      type: 'strategy',
      strategy: this.channelValue.strategy,
      relays: this.channelValue.relayCount(),
    });
    this.emitDebug();
  }

  private heartbeat(): void {
    if (this.phaseValue !== 'joined') return;
    if (this.stateValue.by !== this.selfUserId) {
      if (this.meta.mode === 'site' && this.stateValue.playing) {
        const driver = this.peerForUser(this.stateValue.by);
        if (driver && (!driver.syncProbe || this.now() - driver.syncProbe.at >= 20000)) this.probeSite(driver);
      }
      return;
    }
    // Периодический state не двигает seq: у остальных это refresh, а не конфликт.
    this.sendState();
  }

  private scheduleReconnect(advanceStrategy = false): void {
    if (this.stopped || this.reconnectTimer) return;
    this.clearConnectCheck();
    // Ограничиваем первый поиск. После успешного входа сохраняем прежнее
    // автоматическое восстановление сессии при обрыве сети.
    const firstSearch = !this.selfIsHost && !this.joinedOnce;
    if (advanceStrategy && firstSearch && this.failedStrategies + 1 >= this.strategies.length) {
      this.clearTimers();
      this.resetPeerState();
      this.setPhase('unavailable', this.noHostHint());
      return;
    }
    this.setPhase('reconnecting');
    if (!this.autoTimers) return;
    this.reconnects += 1;
    const delay = Math.min(
      RECONNECT_MAX_MS,
      RECONNECT_BASE_MS * 2 ** Math.min(5, this.reconnects - 1),
    );
    const action = advanceStrategy && firstSearch ? 'Резервный поиск' : 'Переподключение';
    this.hintShown = true;
    this.emit({ type: 'hint', message: `${action} через ${Math.round(delay / 1000)} с…` });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (advanceStrategy) {
        if (firstSearch) this.failedStrategies += 1;
        this.strategyIndex = (this.strategyIndex + 1) % this.strategies.length;
      }
      void this.openChannel();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private resetPeerState(): void {
    const peers = [...this.peers.values()];
    const changed = this.channelValue !== null || peers.length > 0 || this.members.size > 0;
    this.disposeChannel();
    this.relayImages.reset();
    this.queue = Promise.resolve();
    this.signedSends = Promise.resolve();
    this.peers.clear();
    this.members.clear();
    this.pendingVoice.clear();
    this.pendingScreens.clear();
    this.clearJoinRequests();
    this.selfPeerId = '';
    this.hostCandidatePeerId = null;
    // Хост после реконнекта снова хост: иначе он перестанет принимать join.
    if (!this.selfIsHost) this.hostUserId = null;
    for (const peer of peers) {
      this.emit({ type: 'peer-left', peerId: peer.peerId, userId: peer.userId });
    }
    if (changed) {
      this.emitMembers();
      this.emitDebug();
    }
  }

  private isCurrentPeer(peer: PeerAuth): boolean {
    return !this.stopped && this.peers.get(peer.peerId) === peer;
  }

  private setPhase(phase: RoomPhase, message?: string): void {
    this.phaseValue = phase;
    this.emit({ type: 'phase', phase, message });
  }

  private canPublish(): boolean {
    return !this.stopped && this.phaseValue === 'joined' && this.channelValue !== null;
  }

  /**
   * Кто управляет воспроизведением: в режиме B (файл хоста) — только хост,
   * зритель получает уже собранный поток и не может перемотать его у себя.
   */
  private canControl(): boolean {
    return this.canPublish() && !(this.meta.mode === 'stream' && !this.selfIsHost);
  }

  // ---------- Входящие сообщения ----------

  private async handleMessage(raw: unknown, peer: PeerAuth): Promise<void> {
    if (!isEnvelope(raw, this.code)) return;
    if (raw.to !== undefined && raw.to !== this.selfPeerId && raw.to !== this.selfUserId) return;

    switch (raw.t) {
      case 'hello':
        await this.handleHello(raw, peer);
        return;
      case 'join':
        // После миграции хоста join принимает уже другой участник (§4.5).
        if (this.selfIsHost) await this.handleJoin(raw, peer);
        return;
      case 'welcome':
        if (!this.selfIsHost) await this.handleWelcome(raw, peer);
        return;
      case 'join-deny':
        this.handleJoinDeny(raw, peer);
        return;
      case 'join-accept':
        // Гость просто ждёт welcome; accept сам по себе не даёт доступа.
        return;
      default:
        break;
    }

    // Дубликаты учитываем после привязки отправителя к принятому соединению.
    if (!peer.joined || !peer.userId || raw.from !== peer.userId) return;
    const key = `${peer.peerId}:${raw.id}`;
    if (this.seenIds.has(key)) return;
    this.rememberId(key);

    switch (raw.t) {
      case 'host-transfer':
        await this.handleHostTransfer(raw, peer);
        return;
      case 'host-claim':
        this.handleHostClaim(raw);
        return;
      case 'state':
        this.handleState(raw, peer);
        return;
      case 'play':
      case 'pause':
      case 'seek':
      case 'rate':
        this.handleCommand(raw, peer);
        return;
      case 'resync':
        this.handleResync(raw, peer);
        return;
      case 'site-url':
        this.handleSiteUrl(raw);
        return;
      case 'queue':
        this.handleQueue(raw);
        return;
      case 'stream-start':
        this.handleStreamStart(raw);
        return;
      case 'stream-stop':
        if (this.meta.mode === 'stream' && this.isHostPeer(peer) && isStreamStopData(raw.d)) {
          this.emit({ type: 'stream-stop', reason: raw.d.reason ?? 'host-stop' });
        }
        return;
      case 'capability':
        if (this.meta.mode === 'stream' && this.isHostPeer(peer) && isCapabilityData(raw.d)) {
          this.emit({ type: 'capability', capability: raw.d });
        }
        return;
      case 'bye':
        this.handleBye(raw, peer);
        return;
      case 'room-chat':
        this.handleChat(raw, peer);
        return;
      case 'reaction':
        this.handleReaction(raw, peer);
        return;
      case 'typing':
        this.handleTyping(raw, peer);
        return;
      case 'friend-request':
        await this.handleFriendRequest(raw, peer);
        return;
      case 'friend-accept':
        await this.handleFriendAccept(raw, peer);
        return;
      case 'friend-remove':
        await this.handleFriendRemove(raw, peer);
        return;
      case 'dm-message':
        await this.handleDmMessage(raw, peer);
        return;
      case 'dm-ack':
        this.handleDmAck(raw, peer);
        return;
      case 'dm-outbox-offer':
        await this.handleDmOutboxOffer(raw, peer);
        return;
      case 'dm-outbox-sync':
        if (isDmOutboxSyncPayload(raw.d) && this.peerSocialAllowed(peer)) {
          this.emit({ type: 'dm-outbox-sync', from: raw.from, ids: raw.d.ids });
        }
        return;
      case 'relay-image':
        if (this.relayRoom && peer.readyNotified && peer.relayMedia) await this.handleRelayImage(raw.d, peer);
        return;
      case 'relay-image-ack':
        if (this.relayRoom && peer.readyNotified && peer.relayMedia && isImageEndPayload(raw.d)) {
          this.relayImages.acknowledge(raw.d.id, peer.peerId);
        }
        return;
      case 'image-start':
        if (!this.relayRoom && this.peerSocialAllowed(peer)) {
          this.images.start(peer.peerId, raw.d);
        }
        return;
      case 'image-chunk':
        // Чанки приходят только бинарным action `hw-blob` (см. net/blobs.ts),
        // JSON-вариант протокола оставлен на будущее и сейчас игнорируется.
        return;
      case 'image-end':
        if (isImageEndPayload(raw.d)) {
          this.images.end(peer.peerId, raw.d.id);
        }
        return;
      case 'image-cancel':
        if (isImageCancelPayload(raw.d)) {
          this.images.cancel(peer.peerId, raw.d.id);
        }
        return;
      case 'room-meta':
        await this.handleRoomMeta(raw, peer);
        return;
      case 'mute-request':
        this.handleMuteRequest(raw);
        return;
      case 'kick':
      case 'ban':
        await this.handleModeration(raw, peer);
        return;
      default:
        // Остальные типы протокола появятся на следующих этапах.
        return;
    }
  }

  private async handleRelayImage(raw: unknown, peer: PeerAuth): Promise<void> {
    if (!peer.userId || !isRelayImage(raw)) return;
    const member = this.members.get(peer.userId);
    if (raw.scope === 'avatar' && (raw.sha256 !== (member?.avatarHash ?? peer.profile?.avatarHash) ||
        raw.w !== 128 || raw.h !== 128 || raw.mime !== 'image/jpeg')) return;
    const receipt = () => this.send('relay-image-ack', { id: raw.id }, peer.peerId);
    const key = `relay-image:${peer.peerId}:${raw.id}`;
    // A lost receipt should not duplicate the photo or replace its first verified payload.
    if (this.seenIds.has(key)) return receipt();
    if (!this.peerSocialAllowed(peer)) return;
    const bytes = await readRelayImage(raw);
    if (!bytes || !this.isCurrentPeer(peer) || !peer.readyNotified) return;
    this.rememberId(key);
    receipt();
    this.emit({
      type: 'image', id: raw.id, from: peer.userId, name: member?.name ?? peer.profile?.name ?? 'Друг',
      color: member?.color ?? peer.profile?.color ?? '#6ff0c4', mime: raw.mime, w: raw.w, h: raw.h,
      ts: this.now(), bytes, scope: raw.scope,
    });
  }

  private handleChat(
    envelope: { id: string; from: string; ts: number; d: unknown },
    peer: PeerAuth,
  ): void {
    if (!isChatPayload(envelope.d)) return;
    const text = normalizeChatText(envelope.d.text);
    if (!text || !peer.textLimiter.allow(this.now())) return;
    const profile = this.members.get(envelope.from) ?? peer.profile ?? { name: 'Друг', color: '#6ff0c4' };
    this.emit({
      type: 'chat',
      message: {
        id: envelope.id,
        from: envelope.from,
        name: profile.name,
        color: profile.color,
        ts: envelope.ts,
        kind: 'text',
        text,
        replyTo: envelope.d.replyTo,
        self: false,
      },
    });
  }

  private handleReaction(
    envelope: { from: string; d: unknown },
    peer: PeerAuth,
  ): void {
    if (!isReactionPayload(envelope.d) || !this.peerSocialAllowed(peer)) {
      return;
    }
    const profile = peer.profile ?? { name: 'Друг', color: '#6ff0c4' };
    this.emit({
      type: 'reaction',
      from: envelope.from,
      name: profile.name,
      emoji: envelope.d.emoji,
      x: envelope.d.x,
      y: envelope.d.y,
    });
  }

  private handleTyping(envelope: { from: string; d: unknown }, peer: PeerAuth): void {
    if (!isTypingPayload(envelope.d)) {
      return;
    }
    const profile = peer.profile ?? { name: 'Друг', color: '#6ff0c4' };
    this.emit({ type: 'typing', from: envelope.from, name: profile.name, on: envelope.d.on });
  }

  private peerSocialAllowed(peer: PeerAuth): boolean {
    return peer.socialLimiter.allow(this.now());
  }

  // ---------- Друзья и личка: приём (этап 7) ----------

  /**
   * `peer-ready`: пир авторизован и может принимать friend- и dm-сообщения. По этому
   * событию DM-сервис предлагает накопленный outbox.
   */
  private markPeerReady(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer?.userId || !peer.pub || !peer.joined || peer.readyNotified || !this.canPublish()) return;
    peer.readyNotified = true;
    if (peer.relayMedia) this.channelValue?.setRelayMediaPeer?.(peerId, true);
    this.emit({ type: 'peer-ready', peerId, userId: peer.userId });
    if (!this.isCurrentPeer(peer) || !peer.readyNotified) return;
    if (this.voiceStream && (!this.relayRoom || peer.relayMedia)) {
      this.channelValue?.addVoiceStream?.(this.voiceStream, peerId);
    }
    if (this.selfIsHost && this.meta.mode === 'stream' && this.screenStream) {
      this.channelValue?.addScreenStream?.(this.screenStream, peerId);
    }
    const voice = this.pendingVoice.get(peerId);
    const screen = this.pendingScreens.get(peerId);
    this.clearPeerMedia(peerId);
    if (voice) this.emit({ type: 'voice-stream', peerId, userId: peer.userId, stream: voice });
    if (screen && !this.selfIsHost && this.meta.mode === 'stream' && this.isHostPeer(peer)) {
      this.emit({ type: 'screen-stream', peerId, userId: peer.userId, stream: screen });
    }
  }

  private async handleFriendRequest(
    envelope: { from: string; d: unknown; sig?: string },
    peer: PeerAuth,
  ): Promise<void> {
    if (!peer.pub || !isFriendRequestPayload(envelope.d) || !this.peerSocialAllowed(peer)) {
      return;
    }
    if (!(await verifyEnvelope(envelope as Envelope, peer.pub))) {
      return;
    }
    const card: FriendCard = {
      name: envelope.d.name,
      color: envelope.d.color,
      avatarHash: envelope.d.avatarHash,
    };
    this.emit({ type: 'friend-request', from: envelope.from, card, note: envelope.d.note });
  }

  private async handleFriendAccept(
    envelope: { from: string; d: unknown; sig?: string },
    peer: PeerAuth,
  ): Promise<void> {
    if (!peer.pub || !isFriendCard(envelope.d) || !this.peerSocialAllowed(peer)) {
      return;
    }
    if (!(await verifyEnvelope(envelope as Envelope, peer.pub))) {
      return;
    }
    const card: FriendAcceptPayload = {
      name: envelope.d.name,
      color: envelope.d.color,
      avatarHash: envelope.d.avatarHash,
    };
    this.emit({ type: 'friend-accepted', from: envelope.from, card });
  }

  private async handleFriendRemove(
    envelope: { from: string; d: unknown; sig?: string },
    peer: PeerAuth,
  ): Promise<void> {
    if (!peer.pub || !this.peerSocialAllowed(peer)) {
      return;
    }
    if (!(await verifyEnvelope(envelope as Envelope, peer.pub))) {
      return;
    }
    this.emit({ type: 'friend-removed', from: envelope.from });
  }

  private async handleDmMessage(
    envelope: { from: string; d: unknown; sig?: string },
    peer: PeerAuth,
  ): Promise<void> {
    if (!peer.pub || !isDmMessagePayload(envelope.d) || !this.peerSocialAllowed(peer)) {
      return;
    }
    if (!(await verifyEnvelope(envelope as Envelope, peer.pub))) {
      return;
    }
    this.emit({
      type: 'dm',
      from: envelope.from,
      payload: envelope.d,
      envelope: envelope as Envelope,
    });
  }

  private handleDmAck(
    envelope: { from: string; d: unknown },
    peer: PeerAuth,
  ): void {
    if (!isDmAckPayload(envelope.d) || !this.peerSocialAllowed(peer)) {
      return;
    }
    this.emit({ type: 'dm-ack', from: envelope.from, msgId: envelope.d.msgId });
  }

  /**
   * Пачка недоставленного от друга. Подпись каждого конверта проверяется по
   * userId: канал мог быть анонимным (парная/инвайт-комната), а конверты
   * подписаны ключом отправителя.
   */
  private async handleDmOutboxOffer(
    envelope: { from: string; d: unknown },
    peer: PeerAuth,
  ): Promise<void> {
    if (!peer.userId || !isDmOutboxOfferPayload(envelope.d) || !this.peerSocialAllowed(peer)) {
      return;
    }
    const accepted: Envelope[] = [];
    for (const message of envelope.d.messages) {
      if (message.from !== peer.userId || message.to !== this.selfUserId) {
        continue;
      }
      if (!(await verifyEnvelopeWithUserId(message, message.from))) {
        continue;
      }
      accepted.push(message);
    }
    if (accepted.length > 0) {
      this.emit({ type: 'dm-outbox', from: peer.userId, messages: accepted });
    }
  }

  private handlePeerJoin(peerId: string): void {
    if (this.stopped || peerId === this.selfPeerId) return;
    if (this.peers.has(peerId)) {
      // Trystero может заменить соединение с тем же id без onPeerLeave.
      this.handlePeerLeave(peerId);
    }
    const peer: PeerAuth = {
      peerId,
      joined: false,
      limiter: new CommandRateLimiter(),
      textLimiter: new CommandRateLimiter(SOCIAL_MESSAGES_PER_WINDOW, SOCIAL_WINDOW_MS),
      socialLimiter: new CommandRateLimiter(SOCIAL_MESSAGES_PER_WINDOW, SOCIAL_WINDOW_MS),
    };
    this.peers.set(peerId, peer);
    this.sendHello(peer);
    this.emitDebug();
  }

  private handlePeerLeave(peerId: string): void {
    const peer = this.peers.get(peerId);
    this.peers.delete(peerId);
    this.cancelJoinRequest(peerId);
    this.clearPeerMedia(peerId, true);
    if (!peer) return;
    const userId = peer.userId;
    const wasHost = !this.selfIsHost && this.isHostPeer(peer);
    // У гостя пропавшее mesh-соединение не отменяет поручительство хоста.
    if (userId && (this.selfIsHost || wasHost) && this.members.get(userId)?.peerId === peerId) {
      this.members.delete(userId);
      this.emitMembers();
      this.broadcastWelcome();
    }
    if (wasHost) {
      this.hostUserId = null;
      this.scheduleReconnect();
    }
    this.emit({ type: 'peer-left', peerId, userId });
    this.emitDebug();
  }

  private isHostPeer(peer: PeerAuth): boolean {
    return !!peer.userId && peer.userId === this.hostUserId &&
      (this.members.get(peer.userId)?.peerId ?? this.hostCandidatePeerId) === peer.peerId;
  }

  private cancelJoinRequest(peerId: string): void {
    const request = this.pendingJoins.get(peerId);
    if (request) {
      this.pendingJoins.delete(peerId);
      this.emit({ type: 'join-cancelled', peerId, userId: request.userId });
    }
  }

  private clearJoinRequests(): void {
    for (const peerId of this.pendingJoins.keys()) this.cancelJoinRequest(peerId);
  }

  private clearPeerMedia(peerId: string, revoke = false): void {
    this.pendingVoice.delete(peerId);
    this.pendingScreens.delete(peerId);
    if (revoke) {
      this.channelValue?.setRelayMediaPeer?.(peerId, false);
      this.relayImages.removePeer(peerId);
      this.channelValue?.removeVoiceStream?.(peerId);
      if (this.screenStream) this.channelValue?.removeScreenStream?.(this.screenStream, peerId);
    }
  }

  private async handleHello(envelope: Envelope, peer: PeerAuth): Promise<void> {
    const data = envelope.d as Partial<HelloData>;
    if (
      typeof data.nonce !== 'string' || data.nonce.length < 8 || data.nonce.length > 128 ||
      typeof data.userId !== 'string' || data.userId !== envelope.from || data.userId === this.selfUserId ||
      typeof data.host !== 'boolean' || data.ver !== PROTOCOL_VERSION || !validPublicJwk(data.pub)
    ) return;
    if (peer.userId || peer.remoteNonce) return;
    const profile = validProfile(data.profile);
    if (!profile || !(await publicKeyMatchesUserId(data.pub, data.userId)) || !this.isCurrentPeer(peer)) return;
    peer.userId = data.userId;
    peer.pub = data.pub;
    peer.remoteNonce = data.nonce;
    peer.profile = profile;
    peer.relayMedia = this.relayRoom && data.relayMedia === RELAY_MEDIA_VERSION;
    // Повторяем свой nonce только по запросу: старые клиенты не получают
    // лишний hello и не отправляют второе подписанное join.
    if (data.requestReply === true) this.sendHello(peer, false);

    if (this.selfIsHost) return;
    const member = this.members.get(data.userId);
    if (member?.peerId === peer.peerId && this.phaseValue === 'joined') {
      // Только подтверждённая хостом пара (peerId, userId), не одно имя ключа.
      peer.joined = true;
      this.markPeerReady(peer.peerId);
    }
    if (data.host && this.phaseValue !== 'joined' && this.hostUserId === null) {
      this.hostUserId = data.userId;
      this.hostCandidatePeerId = peer.peerId;
      // Приветствие могло прийти в паузе перед переходом на резервный поиск.
      this.clearReconnect();
      this.hintShown = true;
      this.emit({ type: 'hint', message: 'Ждём ответа. Если включён «стук», хост должен подтвердить вход.' });
      this.setPhase('waiting');
      this.armConnectCheck();
      await this.sendJoin(peer.peerId, data.nonce);
    }
  }

  private sendHello(peer: PeerAuth, requestReply = true): void {
    if (!peer.localNonce) {
      peer.localNonce = createNonce();
      peer.localNonceAt = this.now();
    }
    const data: HelloData = {
      nonce: peer.localNonce,
      pub: this.identity.publicJwk,
      userId: this.selfUserId,
      host: this.selfIsHost,
      profile: this.profile,
      ver: PROTOCOL_VERSION,
      ...(requestReply ? { requestReply } : {}),
      ...(this.relayRoom && this.channelValue?.sendBulk ? { relayMedia: RELAY_MEDIA_VERSION } : {}),
    };
    this.send('hello', data, peer.peerId);
  }

  private async sendJoin(peerId: string, nonce: string): Promise<void> {
    const data: JoinData = {
      nonce,
      peerId: this.selfPeerId,
      profile: this.profile,
      ver: PROTOCOL_VERSION,
    };
    if (this.password) {
      // Гость доказывает знание пароля: хеш привязан к коду комнаты.
      if (!this.passwordHashValue) {
        this.passwordHashValue = await passwordHash(this.code, this.password);
      }
      data.pwHash = this.passwordHashValue;
    }
    await this.sendSigned('join', data, peerId);
  }

  private async handleJoin(envelope: Envelope, peer: PeerAuth): Promise<void> {
    const { peerId } = peer;
    if (!peer.userId || !peer.pub || !peer.localNonce) {
      this.send('join-deny', { reason: 'no-hello' }, peerId);
      return;
    }
    const data = envelope.d as Partial<JoinData>;
    if (
      typeof data.nonce !== 'string' ||
      typeof data.peerId !== 'string' ||
      data.ver !== PROTOCOL_VERSION
    ) {
      this.send('join-deny', { reason: 'bad-join' }, peerId);
      return;
    }
    if (data.peerId !== peerId) {
      this.send('join-deny', { reason: 'peer-mismatch' }, peerId);
      return;
    }
    if (data.nonce !== peer.localNonce) {
      this.send('join-deny', { reason: 'wrong-nonce' }, peerId);
      return;
    }
    if (peer.localNonceUsed) {
      this.send('join-deny', { reason: 'nonce-replayed' }, peerId);
      return;
    }
    if (!isNonceFresh(this.now(), peer.localNonceAt ?? 0)) {
      this.send('join-deny', { reason: 'nonce-expired' }, peerId);
      return;
    }
    if (this.password && data.pwHash !== this.passwordHashValue) {
      this.send('join-deny', { reason: 'wrong-password' }, peerId);
      return;
    }
    const profile = validProfile(data.profile);
    if (!profile) {
      this.send('join-deny', { reason: 'bad-profile' }, peerId);
      return;
    }
    const verified = envelope.from === peer.userId && await verifyEnvelope(envelope, peer.pub);
    if (!this.isCurrentPeer(peer) || !this.selfIsHost) return;
    if (!verified) {
      this.send('join-deny', { reason: 'bad-signature' }, peerId);
      this.emit({ type: 'error', message: 'Отклонён вход: неверная подпись' });
      return;
    }
    const banned = await this.isBanned(peer.userId);
    if (!this.isCurrentPeer(peer) || !this.selfIsHost) return;
    const reason = banned ? 'banned' : this.joinCapacityReason(peer.userId, peerId);
    if (reason) {
      this.send('join-deny', { reason }, peerId);
      return;
    }
    peer.localNonceUsed = true;
    if (this.meta.knock) {
      // «Стук»: подпись проверена, но вход подтверждает человек в UI хоста.
      peer.pending = true;
      peer.profile = profile;
      const request: JoinRequestInfo = {
        userId: peer.userId,
        peerId,
        name: profile.name,
        color: profile.color,
        at: this.now(),
      };
      this.pendingJoins.set(peerId, request);
      this.emit({ type: 'join-request', request });
      return;
    }
    await this.admitJoin(peer, profile);
  }

  private joinCapacityReason(userId: string, peerId: string): 'already-member' | 'room-full' | null {
    const member = this.members.get(userId);
    if (member && member.peerId !== peerId) return 'already-member';
    if (!member && this.memberCount >= this.meta.limit) return 'room-full';
    return null;
  }

  /** Добавить проверенного гостя и передать подписанный состав один раз. */
  private async admitJoin(peer: PeerAuth, profile: ProfilePayload): Promise<void> {
    if (!this.isCurrentPeer(peer) || !this.selfIsHost || !peer.userId || peer.joined) return;
    const { peerId } = peer;
    peer.joined = true;
    peer.pending = false;
    peer.profile = profile;
    peer.joinedAt = this.now();
    this.pendingJoins.delete(peerId);
    this.members.set(peer.userId, {
      userId: peer.userId,
      peerId,
      name: profile.name,
      color: profile.color,
      avatarHash: profile.avatarHash,
      joinedAt: peer.joinedAt,
      host: peer.userId === this.selfUserId,
    });
    this.emitMembers();
    // Отправляем обновление старым гостям до welcome нового, не дублируя его.
    this.broadcastWelcome(peerId);
    if (!(await this.sendWelcome(peerId)) || !this.isCurrentPeer(peer) || !this.selfIsHost) return;
    this.connectionRestored();
    if (this.siteQueue && this.meta.mode === 'site') this.send('queue', this.siteQueue, peerId);
    // Источник мог смениться во время подписи welcome, даже если очередь пуста.
    if (this.stateValue.by === this.selfUserId) this.sendState(peerId);
    this.markPeerReady(peerId);
    if (this.streamActive && this.streamInfo) this.send('stream-start', this.streamInfo, peerId);
    if (this.meta.mode === 'stream' && this.capability) this.send('capability', this.capability, peerId);
    this.emitDebug();
  }

  private async sendWelcome(peerId: string): Promise<boolean> {
    const peer = this.peers.get(peerId);
    if (!peer?.remoteNonce || !this.selfIsHost) return false;
    const data: WelcomeData = {
      nonce: peer.remoteNonce,
      hostUserId: this.selfUserId,
      room: this.meta,
      members: this.memberList,
      state: this.playbackSnapshot(),
      epoch: this.epochValue,
    };
    return this.sendSigned('welcome', data, peerId);
  }

  /** Состав изменился: у всех гостей должен обновиться список участников. */
  private broadcastWelcome(except?: string): void {
    if (!this.selfIsHost) return;
    for (const peer of this.peers.values()) {
      if (peer.joined && peer.peerId !== except) void this.sendWelcome(peer.peerId);
    }
  }

  private connectionRestored(): void {
    this.clearReconnect();
    this.joinedOnce = true;
    this.reconnects = 0;
    if (this.phaseValue !== 'joined') this.setPhase('joined');
    if (this.hintShown) this.emit({ type: 'hint', message: null });
    this.hintShown = false;
    this.armConnectCheck();
  }

  private async handleWelcome(envelope: Envelope, hostPeer: PeerAuth): Promise<void> {
    const hostUserId = hostPeer.userId;
    if (!hostPeer.pub || !hostUserId || envelope.from !== hostUserId || !this.isHostPeer(hostPeer)) return;
    const data = envelope.d as Partial<WelcomeData>;
    if (data.nonce !== hostPeer.localNonce || data.hostUserId !== hostUserId ||
        !isRecord(data.room) || !Array.isArray(data.members)) return;
    const room = data.room;
    if (room.code !== this.code || (room.mode !== 'site' && room.mode !== 'local' && room.mode !== 'stream') ||
        (this.relayRoom && room.mode === 'stream')) return;
    // В A/C driver может быть гостем; снимок состояния подписывает хост.
    if (!isValidState(data.state, data.state?.by ?? '') || data.state.src.mode !== room.mode) return;
    const hasMember = (userId: string, peerId: string) => data.members?.some((member: unknown) =>
      isRecord(member) && member.userId === userId && member.peerId === peerId);
    if (!hasMember(hostUserId, hostPeer.peerId) || !hasMember(this.selfUserId, this.selfPeerId)) return;
    const verified = await verifyEnvelope(envelope, hostPeer.pub);
    if (!verified || !this.isCurrentPeer(hostPeer) || !this.isHostPeer(hostPeer)) return;
    const key = `${hostPeer.peerId}:${envelope.id}`;
    if (this.seenIds.has(key)) return;
    this.rememberId(key);
    const epoch = typeof data.epoch === 'number' && Number.isSafeInteger(data.epoch) && data.epoch > 0
      ? data.epoch : this.epochValue;
    // Повторный welcome обновляет состав, а не откатывает уже полученный state.
    const alreadyJoined = this.phaseValue === 'joined';
    if (alreadyJoined && epoch < this.epochValue) return;
    this.epochValue = epoch;
    this.applyRoomMeta(room);
    this.applyMembers(data.members);
    if (alreadyJoined) {
      this.emitMembers();
      this.emit({ type: 'meta', meta: this.meta });
    } else {
      this.stateValue = data.state;
      this.version = { seq: data.state.seq, by: data.state.by };
      this.stateReceivedAt = this.now();
      this.connectionRestored();
      this.emitMembers();
      this.emit({ type: 'joined', meta: this.meta, members: this.memberList, hostUserId, state: this.stateValue });
    }
    for (const peer of this.peers.values()) this.markPeerReady(peer.peerId);
    this.emitDebug();
  }

  private applyRoomMeta(room: RoomMeta): void {
    this.meta = {
      code: this.code,
      title: normalizeRoomTitle(room.title, this.code),
      mode: room.mode,
      limit: Math.min(
        ROOM_LIMIT_MAX,
        Math.max(ROOM_LIMIT_MIN, Number(room.limit) || ROOM_LIMIT_DEFAULT),
      ),
      closed: this.relayRoom || room.closed === true,
      knock: room.knock === true,
    };
  }

  private applyMembers(rawMembers: unknown[]): void {
    this.members.clear();
    for (const rawMember of rawMembers) {
      if (!isRecord(rawMember) || typeof rawMember.userId !== 'string' ||
          typeof rawMember.peerId !== 'string' || rawMember.userId === this.selfUserId) continue;
      const profile = validProfile(rawMember);
      if (!profile) continue;
      this.members.set(rawMember.userId, {
        ...profile,
        userId: rawMember.userId,
        peerId: rawMember.peerId,
        joinedAt: typeof rawMember.joinedAt === 'number' && Number.isFinite(rawMember.joinedAt)
          ? rawMember.joinedAt : this.now(),
        host: rawMember.userId === this.hostUserId,
      });
    }
    for (const peer of this.peers.values()) {
      const confirmed = !!peer.userId && this.members.get(peer.userId)?.peerId === peer.peerId;
      peer.joined = confirmed;
      if (!confirmed && peer.readyNotified) {
        peer.readyNotified = false;
        this.clearPeerMedia(peer.peerId, true);
        this.emit({ type: 'peer-left', peerId: peer.peerId, userId: peer.userId });
      }
    }
  }

  private handleJoinDeny(envelope: Envelope, peer: PeerAuth): void {
    // Отказ относится только к своему незавершённому входу и только от
    // пира, с которым клиент начал handshake. Поздний deny не роняет комнату.
    if (this.phaseValue !== 'waiting' || this.selfIsHost ||
        peer.peerId !== this.hostCandidatePeerId || !this.isHostPeer(peer) || envelope.from !== peer.userId) return;
    const data = envelope.d as { reason?: unknown };
    const reason = typeof data.reason === 'string' ? data.reason : 'unknown';
    const messages: Record<string, string> = {
      'bad-signature': 'Хост отклонил вход: неверная подпись',
      'wrong-nonce': 'Хост отклонил вход: чужой nonce',
      'nonce-replayed': 'Хост отклонил вход: nonce уже использован',
      'nonce-expired': 'Хост отклонил вход: nonce истёк',
      'room-full': 'В комнате нет свободных мест',
      'already-member': 'Это устройство уже вошло в комнату',
      'peer-mismatch': 'Ошибка канала: peerId не совпадает',
      'bad-profile': 'Хост отклонил профиль',
      'no-hello': 'Хост не получил hello',
      'wrong-password': 'Неверный пароль комнаты',
      banned: 'Хост заблокировал вход в эту комнату с вашего устройства',
      'knock-denied': 'Хост отклонил ваш запрос на вход',
    };
    this.stopped = true;
    this.clearTimers();
    this.resetPeerState();
    this.hintShown = false;
    this.emit({ type: 'hint', message: null });
    const message = Object.hasOwn(messages, reason) ? messages[reason]! : `Хост отклонил вход: ${reason}`;
    this.setPhase('error', message);
    this.emit({ type: 'error', message });
  }

  private handleState(envelope: Envelope, peer: PeerAuth): void {
    if (!isValidState(envelope.d, envelope.from)) {
      return;
    }
    const next = envelope.d;
    const fromHost = envelope.from === this.hostUserId;
    if (next.src.mode !== this.meta.mode || (next.src.mode === 'stream' && !fromHost) ||
        (next.src.mode === 'site' && ((next.src.url !== undefined && !validUrl(next.src.url)) ||
          (!fromHost && (next.src.url !== this.stateValue.src.url ||
            JSON.stringify(next.src.player ?? null) !== JSON.stringify(this.stateValue.src.player ?? null) ||
            next.src.quality !== this.stateValue.src.quality))))) {
      return;
    }
    const refresh = isStateRefresh(this.version, { seq: next.seq, by: next.by });
    if (!shouldApplyState(this.version, { seq: next.seq, by: next.by }) && !refresh) {
      return;
    }
    // Refresh принимаем только от текущего driver'а, иначе это подделка seq.
    if (refresh && this.stateValue.by !== next.by) {
      return;
    }
    this.stateValue = {
      playing: next.playing,
      t: next.t,
      rate: next.rate,
      src: next.src,
      seq: next.seq,
      by: next.by,
    };
    this.version = { seq: next.seq, by: next.by };
    const now = this.now();
    this.stateReceivedAt = now;
    if (next.src.mode === 'site') {
      // Оба замера на одних часах. Обычный heartbeat и старые ответы не измеряют RTT.
      const probe = peer.syncProbe;
      if (probe?.id && next.replyTo === probe.id) {
        const rtt = now - probe.at;
        if (rtt >= 0 && rtt <= 1000) {
          peer.siteDelayMs = peer.siteDelayMs === undefined ? rtt / 2 : (3 * peer.siteDelayMs + rtt / 2) / 4;
        }
        peer.syncProbe = { at: probe.at };
      }
      if (next.playing) this.stateReceivedAt -= peer.siteDelayMs ?? 0;
    }
    const drift = this.lastLocal
      ? this.lastLocal.time -
        sampleFromState(this.stateValue, this.stateReceivedAt, this.now()).time
      : null;
    this.emit({
      type: 'state',
      state: this.stateValue,
      receivedAt: this.stateReceivedAt,
      drift,
    });
    this.applyCorrection();
    this.emitDebug();
  }

  private handleCommand(
    envelope: { from: string; t: string; d: unknown },
    peer: PeerAuth,
  ): void {
    // Команду принимаем только от текущего driver'а: он авторитет по времени.
    if (this.stateValue.by !== envelope.from || !peer.limiter.allow(this.now())) {
      return;
    }
    const action = actionFromMessage(envelope.t, envelope.d);
    if (!action) {
      return;
    }
    this.emit({ type: 'command', action, from: envelope.from });
  }

  private handleResync(envelope: Envelope, peer: PeerAuth): void {
    const data = envelope.d as { to?: unknown };
    const to = typeof data.to === 'string' ? data.to : undefined;
    if (to && to !== this.selfUserId) {
      return;
    }
    // Отвечает только текущий driver, чтобы не множить state.
    if (this.stateValue.by !== this.selfUserId) {
      return;
    }
    if (to && this.meta.mode === 'site') {
      this.send('state', { ...this.playbackSnapshot(), replyTo: envelope.id }, peer.peerId);
    } else this.sendState(to ? peer.peerId : undefined);
  }

  private handleSiteUrl(envelope: { from: string; d: unknown }): void {
    if (this.selfIsHost || envelope.from !== this.hostUserId) {
      return;
    }
    const data = envelope.d;
    // URL comes with the versioned state. A late notification cannot overwrite it.
    if (this.meta.mode === 'site' && isRecord(data) && validUrl(data.url) &&
        data.url === this.stateValue.src.url) {
      this.emit({ type: 'site-url', url: data.url });
    }
  }

  private handleQueue(envelope: { from: string; d: unknown }): void {
    if (this.selfIsHost || this.meta.mode !== 'site' || envelope.from !== this.hostUserId) {
      return;
    }
    const data = normalizeQueueData(envelope.d);
    if (data) {
      this.setSiteQueue(data);
    }
  }

  private handleStreamStart(envelope: { from: string; d: unknown }): void {
    if (
      this.selfIsHost ||
      this.meta.mode !== 'stream' ||
      envelope.from !== this.hostUserId ||
      !isStreamStartData(envelope.d)
    ) {
      return;
    }
    this.emit({ type: 'stream-start', info: envelope.d });
    this.emit({ type: 'hint', message: null });
  }

  private handleBye(envelope: { from: string; d: unknown }, peer: PeerAuth): void {
    const data = envelope.d as { reason?: unknown };
    const reason = typeof data.reason === 'string' ? data.reason : 'left';
    const wasHost = this.isHostPeer(peer);
    if (peer.userId && this.members.get(peer.userId)?.peerId === peer.peerId) this.members.delete(peer.userId);
    this.peers.delete(peer.peerId);
    this.clearPeerMedia(peer.peerId, true);
    this.emitMembers();
    this.emit({ type: 'peer-left', peerId: peer.peerId, userId: peer.userId });
    if (!wasHost) {
      this.broadcastWelcome();
      this.emitDebug();
      return;
    }
    if (reason === 'closed') {
      this.finish('closed');
      this.emit({ type: 'error', message: 'Хост закрыл комнату' });
      return;
    }
    if (reason === 'host-left' || reason === 'left') {
      // Режим B: поток шёл с телефона хоста — миграции нет (§4.5).
      if (this.meta.mode === 'stream') {
        this.finish('host-left');
        this.emit({ type: 'error', message: 'Хост закрыл комнату' });
        return;
      }
      this.migrateHost();
    }
  }

  /**
   * Хост ушёл, режим A/C: выбираем преемника детерминированно (минимальный
   * userId среди оставшихся), преемник объявляет host-claim с новой эпохой.
   */
  private migrateHost(): void {
    // Только состав, подтверждённый хостом: случайный пир в сигналинге не
    // должен выиграть выборы. Недостающие члены приходят в welcome-обновлении.
    const candidates: MemberInfo[] = [
      ...this.members.values(),
      {
        userId: this.selfUserId,
        peerId: this.selfPeerId,
        name: this.profile.name,
        color: this.profile.color,
        joinedAt: this.selfJoinedAt,
        host: false,
      },
    ];
    const unique = candidates.filter(
      (member, index, list) =>
        list.findIndex((item) => item.userId === member.userId) === index,
    );
    const successor = pickSuccessor(unique);
    if (!successor) {
      // Остались только мы и ушёл хост — комната закрывается.
      this.finish('host-left');
      return;
    }
    this.epochValue += 1;
    this.hostUserId = successor;
    if (successor === this.selfUserId) {
      this.becomeHost();
      return;
    }
    this.emit({
      type: 'host-changed',
      hostUserId: successor,
      epoch: this.epochValue,
      self: false,
    });
    this.emitDebug();
  }

  /** Стать хостом после миграции: собрать состав из mesh и объявить эпоху. */
  private becomeHost(): void {
    const previousMembers = [...this.members.values()];
    this.members.clear();
    for (const member of previousMembers) {
      if (member.userId !== this.selfUserId) {
        this.members.set(member.userId, { ...member, host: false });
      }
    }
    this.hostUserId = this.selfUserId;
    this.emitMembers();
    this.emit({
      type: 'host-changed',
      hostUserId: this.selfUserId,
      epoch: this.epochValue,
      self: true,
    });
    const claim: HostClaimPayload = { epoch: this.epochValue };
    this.send('host-claim', claim);
    // Новый хост сразу рассылает состав: у гостей он мог устареть.
    this.broadcastWelcome();
    this.setPhase('joined');
    this.broadcastSiteQueue();
    this.emitDebug();
  }

  private async handleRoomMeta(
    envelope: { from: string; d: unknown },
    peer: PeerAuth,
  ): Promise<void> {
    if (!this.isHostPeer(peer) || !peer.pub || !isRoomMetaPayload(envelope.d)) return;
    if (!(await verifyEnvelope(envelope as Envelope, peer.pub)) || !this.isCurrentPeer(peer) ||
        !this.isHostPeer(peer)) return;
    const patch = envelope.d;
    const next: RoomMeta = {
      ...this.meta,
      title:
        patch.title !== undefined
          ? normalizeRoomTitle(patch.title, this.code)
          : this.meta.title,
      limit:
        patch.limit !== undefined
          ? normalizeRoomLimit(patch.limit, this.meta.mode)
          : this.meta.limit,
      closed: this.relayRoom || (patch.closed ?? this.meta.closed),
      knock: patch.knock ?? this.meta.knock,
    };
    this.meta = next;
    this.emit({ type: 'meta', meta: this.meta });
    this.emitMembers();
  }

  private handleMuteRequest(envelope: { from: string; d: unknown }): void {
    if (!isMuteRequestPayload(envelope.d)) {
      return;
    }
    if (envelope.from !== this.hostUserId || envelope.d.target !== this.selfUserId) {
      return;
    }
    const host = this.memberList.find((member) => member.userId === this.hostUserId);
    this.emit({
      type: 'mute-request',
      by: envelope.from,
      name: host?.name ?? 'Хост',
    });
  }

  private async handleModeration(
    envelope: { t: string; from: string; d: unknown },
    peer: PeerAuth,
  ): Promise<void> {
    if (!this.isHostPeer(peer) || !peer.pub || !isKickPayload(envelope.d)) return;
    if (!(await verifyEnvelope(envelope as Envelope, peer.pub)) || !this.isCurrentPeer(peer) ||
        !this.isHostPeer(peer)) return;
    const target = envelope.d.target;
    if (target === this.selfUserId) {
      const reason: 'kicked' | 'banned' = envelope.t === 'ban' ? 'banned' : 'kicked';
      this.emit({
        type: 'kicked',
        reason,
        by: envelope.from,
        until: envelope.d.until,
      });
      this.finish(reason);
      return;
    }
    const member = this.members.get(target);
    if (member) {
      this.members.delete(target);
      const peerId = member.peerId;
      this.peers.delete(peerId);
      this.clearPeerMedia(peerId, true);
      this.emitMembers();
      this.emit({ type: 'peer-left', peerId, userId: target });
    }
  }

  private async handleHostTransfer(envelope: Envelope, hostPeer: PeerAuth): Promise<void> {
    if (!isHostTransferPayload(envelope.d) || this.meta.mode === 'stream' ||
        !hostPeer.pub || !this.isHostPeer(hostPeer) ||
        envelope.from === envelope.d.target || envelope.d.epoch <= this.epochValue) return;
    if (!(await verifyEnvelope(envelope, hostPeer.pub)) || !this.isCurrentPeer(hostPeer) ||
        !this.isHostPeer(hostPeer)) return;
    const target = envelope.d.target;
    if (target !== this.selfUserId && !this.members.has(target)) return;
    this.epochValue = envelope.d.epoch;
    this.hostUserId = target;
    if (target === this.selfUserId) {
      this.becomeHost();
      return;
    }
    this.emit({
      type: 'host-changed',
      hostUserId: target,
      epoch: this.epochValue,
      self: false,
    });
    this.emitDebug();
  }

  private handleHostClaim(envelope: { from: string; d: unknown }): void {
    if (!isHostClaimPayload(envelope.d)) {
      return;
    }
    if (envelope.from !== this.hostUserId) {
      return;
    }
    if (envelope.d.epoch < this.epochValue) {
      return;
    }
    this.epochValue = envelope.d.epoch;
    this.emitDebug();
  }

  /** Завершить комнату локально (закрыта, кик, бан, уход хоста). */
  private finish(reason: string): void {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.clearTimers();
    this.images.dispose();
    this.voiceStream = null;
    this.screenStream = null;
    this.streamActive = false;
    this.streamInfo = null;
    this.resetPeerState();
    this.setPhase('closed');
    this.emit({ type: 'closed', reason });
  }

  private applyCorrection(): void {
    if (!this.lastLocal || this.phaseValue !== 'joined') return;
    // Ведущий задаёт позицию, но сам сайт может восстановить старую скорость.
    const driver = this.stateValue.by === this.selfUserId;
    if (driver && this.meta.mode !== 'site') return;
    const now = this.now();
    const sample = this.lastLocal;
    // Между timeupdate и heartbeat может пройти до секунды. Сравниваем
    // позиции на одном времени, чтобы равные плееры не притормаживали друг друга.
    const age = Math.max(0, now - this.lastLocalAt);
    const site = this.meta.mode === 'site';
    if (site && sample.playing && this.stateValue.playing && age > 1500) return;
    const elapsed = (site ? age : Math.min(1000, age)) / 1000;
    const time = sample.playing ? sample.time + elapsed * sample.rate : sample.time;
    const local = { ...sample, time: sample.duration > 0 ? Math.min(time, sample.duration) : time };
    const action = planCorrection({
      local,
      remote: this.stateValue,
      receivedAt: this.stateReceivedAt,
      now,
      lastCorrectionAt: this.lastCorrectionAt,
    });
    if (!action || (driver && action.kind !== 'rate')) return;
    this.lastCorrectionAt = now;
    this.emit({ type: 'correction', action });
  }

  // ---------- Отправка ----------

  private sendToReadyPeers(envelope: Envelope): void {
    const channel = this.channelValue;
    if (!channel) return;
    for (const peer of this.peers.values()) {
      if (peer.readyNotified) channel.send(envelope, peer.peerId);
    }
  }

  private send(type: string, data: unknown, to?: string, id?: string): void {
    if (!this.channelValue) {
      return;
    }
    const envelope = createEnvelope(type, data, this.selfUserId, this.code, {
      to,
      now: this.now(),
      id,
    });
    this.sendOnChannel(envelope, to);
  }

  /** Релейный канал шифрует каждое сообщение отдельно для допущенного получателя. */
  private sendOnChannel(envelope: Envelope, to?: string): void {
    if (this.relayRoom && !to) this.sendToReadyPeers(envelope);
    else this.channelValue?.send(envelope, to);
  }

  /** Транспорт чанков фото: JSON-контроль + бинарные кадры (§4.1). */
  private blobTransport(recipients: string[]): BlobTransport {
    const allowed = new Set(recipients);
    const readyPeers = (): PeerAuth[] => [...this.peers.values()].filter(
      (peer) => allowed.has(peer.peerId) && peer.readyNotified && this.isCurrentPeer(peer),
    );
    return {
      sendJson: (type, data, to) => {
        if (to) {
          const peer = this.peers.get(to);
          if (peer?.readyNotified && this.isCurrentPeer(peer)) this.send(type, data, to);
          return;
        }
        for (const peer of readyPeers()) this.send(type, data, peer.peerId);
      },
      sendBlob: (frame, to) => {
        const channel = this.channelValue;
        if (!channel) return;
        if (to) {
          const peer = this.peers.get(to);
          if (peer?.readyNotified && this.isCurrentPeer(peer)) channel.sendBlob(frame, to);
          return;
        }
        for (const peer of readyPeers()) channel.sendBlob(frame, peer.peerId);
      },
    };
  }

  private sendSigned(type: string, data: unknown, to?: string, excludedPeerId?: string): Promise<boolean> {
    const channel = this.channelValue;
    const peer = to ? this.peers.get(to) : undefined;
    if (!channel || this.stopped || (to && !peer)) return Promise.resolve(false);
    const envelope = createEnvelope(type, data, this.selfUserId, this.code, { to, now: this.now() });
    const current = () => !this.stopped && this.channelValue === channel && (!peer || this.isCurrentPeer(peer));
    // WebCrypto может завершить две подписи в обратном порядке. Снимки состава
    // и настройки отправляем по порядку, не перенося сообщения в новый канал.
    const sending = this.signedSends.then(async () => {
      if (!current()) return false;
      try {
        envelope.sig = await signEnvelope(envelope, this.identity.privateJwk);
        if (!current()) return false;
        this.sendOnChannel(envelope, to);
        if (excludedPeerId) channel.send(envelope, excludedPeerId);
        return true;
      } catch (error) {
        if (current()) this.emit({
          type: 'error',
          message: `Не удалось отправить ${type}: ${error instanceof Error ? error.message : String(error)}`,
        });
        return false;
      }
    });
    this.signedSends = sending.then(() => undefined);
    return sending;
  }

  private sendCommand(action: PlaybackAction): void {
    switch (action.kind) {
      case 'play':
      case 'pause':
        this.send(action.kind, {});
        break;
      case 'seek':
        this.send('seek', { t: action.t ?? 0 });
        break;
      case 'rate':
        this.send('rate', { rate: action.rate ?? 1 });
        break;
      default:
        break;
    }
  }

  private playbackSnapshot(): PlaybackState {
    const state = this.stateValue;
    return { ...state, t: sampleFromState(state, this.stateReceivedAt, this.now()).time };
  }

  private sendState(to?: string): void {
    this.send('state', this.playbackSnapshot(), to);
  }

  private sourceWithDuration(sample: PlaybackSample): PlaybackSource {
    return {
      ...this.stateValue.src,
      duration: sample.duration > 0 ? sample.duration : this.stateValue.src.duration,
    };
  }

  // ---------- Служебное ----------

  private emitMembers(): void {
    this.emit({ type: 'members', members: this.memberList });
  }

  private emitDebug(): void {
    this.emit({
      type: 'debug',
      peers: this.peers.size,
      seq: this.stateValue.seq,
      driverId: this.stateValue.by,
    });
  }

  private rememberId(id: string): void {
    this.seenIds.add(id);
    if (this.seenIds.size > MAX_SEEN_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (typeof oldest === 'string') {
        this.seenIds.delete(oldest);
      }
    }
  }

  private clearConnectCheck(): void {
    if (this.connectCheckTimer) {
      clearTimeout(this.connectCheckTimer);
      this.connectCheckTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearConnectCheck();
    this.clearReconnect();
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
