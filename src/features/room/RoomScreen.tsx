import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DEV_TOOLS } from '../../app/flags';
import type { PlaybackControlActions } from '../../app/PlaybackControls';
import { createPlaybackControlsTimer } from '../../app/playbackControlsTimer';
import { TopBar } from '../site/TopBar';
import { isSiteStandby, sitePageLabel } from '../site/sitePresentation';
import { RoomBar } from './RoomBar';
import { roomTitleOrCode } from './roomCopy';
import { VideoWindow, type VideoWindowRect } from './VideoWindow';
import { siteWindowRect } from './videoWindowGeometry';
import { observeRoomViewport } from './roomViewport';
import { RoomBackdrop } from './RoomBackdrop';
import { RoomQueue } from './RoomQueue';
import { BrowseOverlay } from './BrowseOverlay';
import {
  appendSiteQueueItem,
  nextSiteQueueIndex,
  sameSiteQueueUrl,
  siteQueueIndex,
  type BrowseQueueIntent,
} from './siteQueue';
import { SiteBrowseSession } from './siteBrowseSession';
import { canStartSitePlayback, planSiteAlignment } from './sitePlayback';
import { LocalPlayer, type LocalPlayerHandle } from '../localplay/LocalPlayer';
import {
  RemoteStreamPlayer,
  type RemoteStreamPlayerHandle,
} from '../videofile/RemoteStreamPlayer';
import { describeCaptureError, isMkvName } from '../../media/capture';
import { StreamEngine } from '../../media/stream';
import {
  STREAM_MKV_WARNING,
  STREAM_VIEWER_WARNING,
  captureLabel,
  streamStatusLine,
  viewersLabel,
} from '../videofile/streamCopy';
import { ChatDock } from '../chat/ChatDock';
import { ChatPanel } from '../chat/ChatPanel';
import { FullscreenChatNotice } from '../chat/FullscreenChatNotice';
import { FloatingReactions } from '../chat/Reactions';
import { ImageViewer } from '../chat/ImageViewer';
import { RemoteAudio } from '../voice/RemoteAudio';
import { imageUrlFromBytes, type PreparedImage } from '../chat/imagePrep';
import { startChatPhoto } from '../chat/outgoingPhoto';
import type { SiteController } from '../site/useSiteController';
import { useSiteQuality } from '../site/quality/useSiteQuality';
import {
  BLANK_URL,
  TEST_PAGE_URL,
  YOUTUBE_URL,
  closeBrowseSite,
  confirmBrowseSite,
  goBackBrowseSite,
  normalizeUrl,
  openBrowseSite,
  sendSiteCommand,
  setVideoFullscreen,
  siteDiagnostics,
} from '../../native/siteBridge';
import type { LocalProfile } from '../../db/repo/identity';
import { isRelayRoomCode, LOBBY_ROOM_ID, roomLink } from '../../net/protocol';
import {
  actionFromVideoEvent,
  projectState,
  STREAM_MAX_VIEWERS,
  type ChatMessage,
  type PlaybackAction,
  type PlaybackSample,
  type PlaybackState,
  type SitePlayer,
  type QueueData,
  type QueueItem,
  type RoomMetaPayload,
  type RoomMode,
  type RoomRole,
  type StreamStartData,
} from '../../net/protocol';
import type { Identity } from '../../net/identity';
import { RoomClient, type RoomEvent } from '../../net/room';
import { connectTrystero } from '../../net/trystero';
import { LobbyPublisher } from '../../net/lobby';
import { ModerationPanel } from './ModerationPanel';
import { JoinRequests } from './JoinRequests';
import type { RoomSetup } from '../lobby/types';
import { useRoomStore } from '../../stores/room';
import { useChatStore } from '../../stores/chat';
import { useSettingsStore } from '../../stores/settings';
import { useFriendsStore } from '../../stores/friends';
import { SETTINGS_KEYS, readSetting, writeSetting } from '../../db/repo/settings';
import { listRoomMessages, saveRoomMessage } from '../../db/repo/chat';
import { listBlocks, pruneBlocks, blockUser, BAN_SESSION_MS } from '../../db/repo/blocklist';
import { attachDmImage } from '../../db/repo/dm';
import { updateFriendAvatar } from '../../db/repo/friends';
import {
  mediaImageUrl,
  readAvatarBytes,
  saveAvatar,
  saveMediaImage,
} from '../../db/repo/media';
import { sanitizeRecent } from '../chat/emoji';
import { DuckingController } from '../../media/ducking';
import { VoiceEngine, describeVoiceError, isVoiceSupported } from '../../media/voice';
import { isRelayVoiceSupported } from '../../media/relayVoice';
import { RELAY_IMAGE_MAX_BYTES } from '../../net/relayImages';
import {
  pushSiteFrame,
  resetAccent,
  setAccentPip,
} from '../../media/accentRuntime';
import {
  flushOutboxToPeer,
  handleDmEvent,
  rememberIncomingDmImage,
  type DmContext,
} from '../../net/dm';
import { SessionTracker } from '../stats/sessionTracker';
import { type PlaybackView } from '../../app/playback';
import { Icon } from '../../app/icons';
import { PipLayer } from '../pip/PipLayer';
import {
  pipMessageLine,
  sessionPayload,
  sessionSignature,
  type SessionPayloadInput,
} from '../pip/pipState';
import { enterPip, readSessionInfo } from '../../native/pip';
import { setRegionSyncPaused } from '../../native/regions';
import {
  setKeepScreenOn,
  startSession,
  stopSession,
  updateSession,
} from '../../native/service';

interface RoomScreenProps {
  code: string;
  role: RoomRole;
  initialMode: RoomMode | null;
  /** Настройки созданной комнаты (у гостя null — они придут в welcome). */
  setup: RoomSetup | null;
  password: string | null;
  identity: Identity;
  profile: LocalProfile;
  site: SiteController;
  zonesOpen: boolean;
  onToggleZones: () => void;
  onLeave: () => void;
  onJoined: (code: string, mode: RoomMode) => void;
  notify: (text: string) => void;
}

interface LocalFile {
  name: string;
  size: number;
  url: string;
}

const EMPTY_VIEW: PlaybackView = {
  found: false,
  playing: false,
  time: 0,
  duration: 0,
  rate: 1,
};

const TYPING_IDLE_MS = 2500;
const DEFAULT_REACTION_X = 0.5;
const DEFAULT_REACTION_Y = 0.62;
/** Поиск (этап 8): тап по окну без видео открывает Google. */
const GOOGLE_URL = 'https://www.google.com/';
const WINDOW_RADIUS = 18;

function sampleFromView(view: PlaybackView, action: PlaybackAction): PlaybackSample {
  return {
    playing: action.kind === 'play' ? true : action.kind === 'pause' ? false : view.playing,
    time: action.kind === 'seek' ? (action.t ?? view.time) : view.time,
    rate: action.kind === 'rate' ? (action.rate ?? view.rate) : view.rate,
    duration: view.duration,
  };
}

function videoDataSample(data: Record<string, unknown>): PlaybackSample {
  return {
    playing: data.playing === true,
    time: typeof data.time === 'number' ? data.time : 0,
    rate: typeof data.rate === 'number' ? data.rate : 1,
    duration: typeof data.duration === 'number' ? data.duration : 0,
  };
}

/** Комната: транспорт, синхронизация, голос и чат (режимы A и C). */
export function RoomScreen({
  code,
  role,
  initialMode,
  setup,
  password,
  identity,
  profile,
  site,
  zonesOpen,
  onToggleZones,
  onLeave,
  onJoined,
  notify,
}: RoomScreenProps) {
  const roomRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = roomRef.current;
    return element ? observeRoomViewport(element) : undefined;
  }, []);
  const relayRoom = isRelayRoomCode(code);
  const snapshot = useRoomStore();
  const chat = useChatStore();
  const settings = useSettingsStore();
  const [localView, setLocalView] = useState<PlaybackView>(EMPTY_VIEW);
  const [localFile, setLocalFile] = useState<LocalFile | null>(null);
  const [viewerImageId, setViewerImageId] = useState<string | null>(null);
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const hasRemoteVoice = Object.keys(remoteStreams).length > 0;
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceMuted, setVoiceMuted] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceLevel, setVoiceLevel] = useState(0);
  const [speaking, setSpeaking] = useState<Record<string, string>>({});
  const [pipActive, setPipActive] = useState(false);
  const [pipSupported, setPipSupported] = useState(true);
  const [moderationOpen, setModerationOpen] = useState(false);
  const [playbackSettingsOpen, setPlaybackSettingsOpen] = useState(false);
  // Стрим файла хоста (этап 5): у хоста — исходящий поток, у зрителя — входящий.
  const [hostStreaming, setHostStreaming] = useState(false);
  const [streamInfo, setStreamInfo] = useState<StreamStartData | null>(null);
  const [streamStarted, setStreamStarted] = useState(false);
  const [streamStopped, setStreamStopped] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [remotePlaying, setRemotePlaying] = useState(false);
  const [remoteDimensions, setRemoteDimensions] = useState({ width: 0, height: 0 });
  const [ageGateHidden, setAgeGateHidden] = useState(false);
  // Этап 8: видео-окно комнаты, полноэкранный поиск и очередь видео.
  const [browse, setBrowse] = useState(false);
  const [candidateHref, setCandidateHref] = useState<string | null>(null);
  const [windowControls, setWindowControls] = useState(false);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [queueOpen, setQueueOpenState] = useState(false);
  const queueOpenRef = useRef(false);
  const setQueueOpen = useCallback((open: boolean) => {
    queueOpenRef.current = open;
    setQueueOpenState(open);
  }, []);
  /** Полноэкранный просмотр: сайт или файл на весь экран без панелей комнаты. */
  const [fullscreen, setFullscreen] = useState(false);
  /** Прямоугольник окна в координатах экрана: по нему вырезаем фон. */
  const [windowRect, setWindowRect] = useState<VideoWindowRect | null>(null);

  const clientRef = useRef<RoomClient | null>(null);
  const siteRef = useRef(site);
  const lobbyRef = useRef<LobbyPublisher | null>(null);
  /** Локальный бан-лист: хост не пускает забаненных, гость не идёт к ним. */
  const blockedRef = useRef<Set<string>>(new Set());
  const localRef = useRef<LocalPlayerHandle>(null);
  const remoteRef = useRef<RemoteStreamPlayerHandle>(null);
  const streamEngineRef = useRef<StreamEngine | null>(null);
  const streamInfoRef = useRef<StreamStartData | null>(null);
  const localFileRef = useRef<LocalFile | null>(null);
  const modeRef = useRef<RoomMode>(initialMode ?? 'site');
  const applyingRemoteUntil = useRef(0);
  const correctionTimer = useRef<number | null>(null);
  const lastCorrectionCheck = useRef(0);
  const lastLoadedUrl = useRef('');
  const lastPublishedUrl = useRef('');
  const leaving = useRef(false);
  const roomMediaStopped = useRef(false);
  const backAtMount = useRef(site.status.backRootAt);
  const closeTimer = useRef<number | null>(null);
  const notifyRef = useRef(notify);
  const onLeaveRef = useRef(onLeave);
  const onJoinedRef = useRef(onJoined);
  const voiceEngineRef = useRef<VoiceEngine | null>(null);
  const pendingMic = useRef<VoiceEngine | null>(null);
  const duckingRef = useRef<DuckingController | null>(null);
  const memberNameRef = useRef<(peerId: string) => string>(() => 'Друг');
  const preparedRef = useRef(new Map<string, PreparedImage>());
  const preparingPhotos = useRef(new Map<string, () => void>());
  const photoSources = useRef(new Map<string, File>());
  const viewerRef = useRef<string | null>(null);
  const typingTimer = useRef<number | null>(null);
  const sessionStarted = useRef(false);
  const sessionStartedAt = useRef(Date.now());
  const sessionSignatureRef = useRef('');
  /** Статистика сессии (этап 7): играем/микрофон читаются на каждом тике. */
  const trackerRef = useRef<SessionTracker | null>(null);
  const endReasonRef = useRef<'left' | 'host-left' | 'timeout' | 'kick' | 'banned' | 'closed' | 'error'>(
    'left',
  );
  const playingRef = useRef(false);
  const micOnRef = useRef(false);
  const pipHandlers = useRef<{
    toggle: () => void;
    play: () => void;
    pause: () => void;
    seek: (seconds: number) => void;
    mic: () => void;
    leave: () => void;
  }>({
    toggle: () => undefined,
    play: () => undefined,
    pause: () => undefined,
    seek: () => undefined,
    mic: () => undefined,
    leave: () => undefined,
  });
  /** Этап 8: поиск, окно и очередь. */
  const browseRef = useRef<SiteBrowseSession | null>(null);
  const fullscreenRef = useRef(false);
  const urlRef = useRef('');
  const lastWindowSig = useRef('');
  const queueRef = useRef<QueueData>({ items: [], index: 0 });
  const queueLaunch = useRef<{
    url: string;
    previousUrl: string;
    playRequested: boolean;
    replay: boolean;
  } | null>(null);
  const guestSiteSyncUrl = useRef('');
  const guestStartupSource = useRef('');
  const nextQueueRef = useRef<() => void>(() => undefined);

  notifyRef.current = notify;
  onLeaveRef.current = onLeave;
  onJoinedRef.current = onJoined;
  siteRef.current = site;
  modeRef.current = snapshot.mode;
  localFileRef.current = localFile;
  streamInfoRef.current = streamInfo;
  viewerRef.current = viewerImageId;
  fullscreenRef.current = fullscreen;
  urlRef.current = site.status.url;
  /** Хост «по факту»: после передачи/миграции роль в снимке меняется. */
  const selfHost =
    snapshot.hostUserId !== null
      ? snapshot.hostUserId === identity.userId
      : role === 'host';
  memberNameRef.current = (peerId: string) => {
    const member = useRoomStore
      .getState()
      .members.find((item) => item.peerId === peerId);
    return member?.name ?? 'Друг';
  };

  // ---------- Фон и PiP: снимок комнаты для нативного слоя (этап 4) ----------

  const buildSessionInput = useCallback((): SessionPayloadInput => {
    const state = useRoomStore.getState();
    const mode = state.mode;
    const status = siteRef.current.status;
    const siteVideo = status.video;
    const local = localRef.current;
    const file = localFileRef.current;
    const streamGuest = mode === 'stream' && !selfHost;
    const messages = useChatStore.getState().messages;
    const hasMedia = mode === 'site'
      ? siteVideo.found && siteVideo.width > 0
      : streamGuest ? remoteStream !== null : localView.found;
    const dimensions = mode === 'site'
      ? { width: siteVideo.width, height: siteVideo.height }
      : streamGuest ? remoteDimensions : local?.dimensions();
    const playback = mode === 'site' ? siteVideo : streamGuest ? null : local?.sample();
    return {
      code,
      title: mode === 'site'
        ? status.title
        : mode === 'stream'
          ? streamInfoRef.current?.fileName ?? state.playback?.src.fileName ?? file?.name
          : file?.name,
      mediaKey: mode === 'site' ? `${status.url}|${siteVideo.src}`
        : streamGuest ? remoteStream?.id : local?.video()?.currentSrc,
      mode,
      roomActive: true, // Снимок отправляется только для открытой сессии, в том числе при переподключении.
      hasMedia,
      canControl: !streamGuest,
      playing: playback?.playing ?? remotePlaying,
      micOn: voiceActive && !voiceMuted,
      voiceActive: voiceActive || hasRemoteVoice,
      message: pipMessageLine(messages.at(-1)),
      videoWidth: dimensions?.width,
      videoHeight: dimensions?.height,
      position: playback?.time,
      duration: playback?.duration,
      playbackRate: playback?.rate,
      pipEnabled: settings.pipEnabled,
    };
  }, [
    code, hasRemoteVoice, localView.found, remoteDimensions, remotePlaying,
    remoteStream, selfHost, settings.pipEnabled, voiceActive, voiceMuted,
  ]);

  useEffect(() => {
    void readSessionInfo().then((info) => {
      if (info) {
        setPipSupported(info.pipSupported);
      }
    });
  }, []);

  // Единственный снимок для Android MediaSession, фонового сервиса и PiP.
  useEffect(() => {
    if (roomMediaStopped.current || snapshot.code !== code ||
        snapshot.phase === 'closed' || snapshot.phase === 'error' ||
        (!sessionStarted.current && snapshot.phase !== 'joined')) return;
    const input = buildSessionInput();
    const signature = sessionSignature(sessionPayload(input));
    if (signature === sessionSignatureRef.current) return;
    sessionSignatureRef.current = signature;

    if (!sessionStarted.current) {
      sessionStarted.current = true;
      sessionStartedAt.current = Date.now();
      void startSession(input).then((result) => {
        if (!result.ok && result.error && !leaving.current) notifyRef.current(result.error);
      });
    } else {
      void updateSession(input);
    }
  }, [
    buildSessionInput, snapshot.phase, snapshot.mode, site.status.video,
    site.status.title, localView, localFile, chat.messages, streamInfo,
  ]);

  const clearRateCorrection = useCallback((): boolean => {
    if (correctionTimer.current === null) return false;
    window.clearTimeout(correctionTimer.current);
    correctionTimer.current = null;
    return true;
  }, []);

  const applyRemote = useCallback((action: PlaybackAction) => {
    if (roomMediaStopped.current) return;
    if (modeRef.current === 'site') {
      // Поиск — отдельный WebView; команды актуальны только для готового плеера комнаты.
      const { loading, video } = siteRef.current.status;
      if (queueLaunch.current || guestSiteSyncUrl.current || loading || !video.found) return;
      applyingRemoteUntil.current = Date.now() + 800;
      siteRef.current.applyPlayback(action);
    } else if (localRef.current?.video()?.readyState) {
      applyingRemoteUntil.current = Date.now() + 800;
      localRef.current.apply(action);
    }
  }, []);

  const applyStateToLocal = useCallback(
    (state: PlaybackState) => {
      const local = localRef.current;
      if (modeRef.current !== 'local' || !local?.video()?.readyState) return;
      clearRateCorrection();
      const receivedAt = useRoomStore.getState().stateReceivedAt || Date.now();
      const projected = projectState(state, receivedAt, Date.now());
      const duration = local.duration();
      const atEnd = duration > 0 && projected >= duration;
      applyRemote({ kind: 'seek', t: atEnd ? duration : projected });
      applyRemote({ kind: 'rate', rate: state.rate });
      applyRemote({ kind: state.playing && !atEnd ? 'play' : 'pause' });
    },
    [applyRemote, clearRateCorrection],
  );

  const applyCorrection = useCallback(
    (action: PlaybackAction) => {
      if (action.kind === 'rate') clearRateCorrection();
      applyRemote(action);
      if (action.kind === 'rate' && action.holdMs && action.restoreRate !== undefined) {
        correctionTimer.current = window.setTimeout(() => {
          correctionTimer.current = null;
          // На время коррекции ведущий мог успеть сменить скорость.
          applyRemote({ kind: 'rate', rate: clientRef.current?.playback.rate ?? action.restoreRate });
        }, action.holdMs);
      }
    },
    [applyRemote, clearRateCorrection],
  );

  const reportAction = useCallback((action: PlaybackAction, sample: PlaybackSample) => {
    const client = clientRef.current;
    if (!client || client.phase !== 'joined') return;
    // Пользовательские кнопки не блокируем защитой от эха: она нужна только
    // для событий media/WebView, вызванных программно.
    if (clearRateCorrection() && action.kind !== 'rate') {
      sample = { ...sample, rate: client.playback.rate };
      applyRemote({ kind: 'rate', rate: sample.rate });
    }
    client.publishAction(action, sample);
  }, [applyRemote, clearRateCorrection]);

  const loadedPlayer = useRef('null');
  const loadSiteOnce = useCallback((url: string, realign = false, player?: SitePlayer) => {
    if (!url) return;
    const playerKey = JSON.stringify(player ?? null);
    const playerChanged = loadedPlayer.current !== playerKey;
    const sameTarget = sameSiteQueueUrl(url, lastLoadedUrl.current) && !playerChanged;
    if (sameTarget && !realign) return;
    clearRateCorrection();
    lastLoadedUrl.current = url;
    loadedPlayer.current = playerKey;
    guestSiteSyncUrl.current = url;
    guestStartupSource.current = '';
    if (playerChanged || !sameSiteQueueUrl(url, siteRef.current.status.url)) void siteRef.current.openUrl(url, player);
  }, [clearRateCorrection]);

  const stopRoomMedia = useCallback(() => {
    if (roomMediaStopped.current) return;
    roomMediaStopped.current = true;
    clearRateCorrection();
    localRef.current?.apply({ kind: 'pause' });
    remoteRef.current?.stop();
    streamEngineRef.current?.stop();
    streamEngineRef.current = null;
    pendingMic.current = null;
    voiceEngineRef.current?.stop();
    void stopSession(code);
  }, [clearRateCorrection, code]);

  const leave = useCallback(() => {
    if (leaving.current) {
      return;
    }
    leaving.current = true;
    stopRoomMedia();
    const client = clientRef.current;
    clientRef.current = null;
    lobbyRef.current?.stop();
    lobbyRef.current = null;
    if (client) {
      void client.stop(client.selfIsHost ? 'host-left' : 'left');
    }
    onLeaveRef.current();
  }, [stopRoomMedia]);

  // ---------- Чат: отправка ----------

  const persistMessage = useCallback((message: ChatMessage) => {
    if (!useChatStore.getState().saveHistory || message.kind !== 'text' || !message.text) {
      return;
    }
    void saveRoomMessage(code, message).catch(() => undefined);
  }, [code]);

  const sendChat = useCallback(() => {
    const client = clientRef.current;
    const store = useChatStore.getState();
    if (!store.draft.trim()) return;
    if (!client || client.phase !== 'joined') {
      notifyRef.current('Дождитесь подключения к комнате — черновик сохранён');
      return;
    }
    const message = client.sendChat(store.draft);
    if (!message) {
      notifyRef.current('Слишком быстро — попробуйте ещё раз');
      return;
    }
    store.addMessage(message);
    store.setDraft('');
    persistMessage(message);
    client.sendTyping(false);
    if (typingTimer.current !== null) {
      window.clearTimeout(typingTimer.current);
      typingTimer.current = null;
    }
  }, [persistMessage]);

  const onDraft = useCallback((text: string) => {
    const store = useChatStore.getState();
    store.setDraft(text);
    const client = clientRef.current;
    if (!client) {
      return;
    }
    client.sendTyping(text.trim().length > 0);
    if (typingTimer.current !== null) {
      window.clearTimeout(typingTimer.current);
    }
    typingTimer.current = window.setTimeout(() => {
      typingTimer.current = null;
      clientRef.current?.sendTyping(false);
    }, TYPING_IDLE_MS);
  }, []);

  const rememberEmoji = useCallback((emoji: string) => {
    const store = useChatStore.getState();
    store.rememberEmoji(emoji);
    void writeSetting(SETTINGS_KEYS.emojiRecent, store.recents).catch(() => undefined);
  }, []);

  const onEmoji = useCallback(
    (emoji: string) => {
      const store = useChatStore.getState();
      store.setDraft(`${store.draft}${emoji}`);
      store.setEmojiOpen(false);
      rememberEmoji(emoji);
    },
    [rememberEmoji],
  );

  const sendReaction = useCallback(
    (emoji: string) => {
      const client = clientRef.current;
      if (!client) {
        return;
      }
      const position = {
        x: DEFAULT_REACTION_X + (Math.random() - 0.5) * 0.32,
        y: DEFAULT_REACTION_Y + (Math.random() - 0.5) * 0.06,
      };
      const sent = client.sendReaction(emoji, position);
      if (!sent) {
        return;
      }
      useChatStore.getState().addReaction({
        emoji,
        from: identity.userId,
        name: profile.displayName,
        x: sent.x ?? position.x,
        y: sent.y ?? position.y,
        self: true,
      });
      rememberEmoji(emoji);
    },
    [identity.userId, profile.displayName, rememberEmoji],
  );

  /** Отправка фото: прогресс, отмена и повтор живут в ChatPanel. */
  const sendPreparedImage = useCallback((prepared: PreparedImage, reservedId?: string) => {
    const client = clientRef.current;
    const store = useChatStore.getState();
    if (!client) {
      return;
    }
    let imageId = '';
    const handle = client.sendImage(
      { bytes: prepared.bytes, mime: prepared.mime, w: prepared.w, h: prepared.h },
      {
        id: reservedId,
        onProgress: (sent, total) => {
          if (!imageId) {
            return;
          }
          useChatStore.getState().setTransfer({
            id: imageId,
            direction: 'out',
            progress: sent,
            total,
          });
        },
      },
    );
    imageId = handle.id;
    preparedRef.current.set(imageId, prepared);
    store.setImage(imageId, prepared.previewUrl);
    store.addMessage({
      id: imageId,
      from: identity.userId,
      name: profile.displayName,
      color: profile.nameColor,
      ts: Date.now(),
      kind: 'image',
      imageId,
      self: true,
      pending: true,
    });
    store.updateMessage(imageId, { pending: true, failed: false, text: undefined });
    store.setTransfer({
      id: imageId,
      direction: 'out',
      progress: 0,
      total: prepared.bytes.byteLength,
      phase: 'sending',
    });
    void handle.done.then((result) => {
      if (clientRef.current !== client) return;
      const state = useChatStore.getState();
      state.clearTransfer(imageId);
      if (result.ok) {
        state.updateMessage(imageId, { pending: false });
        preparedRef.current.delete(imageId);
        return;
      }
      state.updateMessage(imageId, {
        pending: false,
        failed: true,
        text: result.cancelled ? 'Отменено' : undefined,
      });
      if (!result.cancelled) {
        notifyRef.current(result.error ?? 'Фото не доставлено');
      }
    });
  }, [identity.userId, profile.displayName, profile.nameColor]);

  const onPhoto = useCallback(
    (file: File, reservedId?: string) => {
      const client = clientRef.current;
      if (!client) return;
      try {
        const preparation = startChatPhoto({ file, id: reservedId,
          author: { userId: identity.userId, name: profile.displayName, color: profile.nameColor },
          maxBytes: relayRoom ? RELAY_IMAGE_MAX_BYTES : undefined,
          isCurrent: () => clientRef.current === client,
          send: (prepared, id) => {
            photoSources.current.delete(id);
            sendPreparedImage(prepared, id);
          }, notify: (message) => notifyRef.current(message),
        });
        photoSources.current.set(preparation.id, file);
        preparingPhotos.current.set(preparation.id, preparation.cancel);
        void preparation.done.finally(() => {
          if (preparingPhotos.current.get(preparation.id) === preparation.cancel) preparingPhotos.current.delete(preparation.id);
        });
      } catch (error) {
        notifyRef.current(error instanceof Error ? error.message : 'Не удалось подготовить фото');
      }
    },
    [relayRoom, sendPreparedImage, identity.userId, profile.displayName, profile.nameColor],
  );

  const onRetryImage = useCallback(
    (messageId: string) => {
      const prepared = preparedRef.current.get(messageId);
      if (prepared) {
        sendPreparedImage(prepared, messageId);
        return;
      }
      const source = photoSources.current.get(messageId);
      if (source) {
        onPhoto(source, messageId);
        return;
      }
      notifyRef.current('Выберите фото заново');
    },
    [sendPreparedImage, onPhoto],
  );

  const onCancelTransfer = useCallback((imageId: string) => {
    preparingPhotos.current.get(imageId)?.();
    clientRef.current?.cancelImage(imageId);
  }, []);

  const toggleSaveHistory = useCallback(() => {
    const store = useChatStore.getState();
    const next = !store.saveHistory;
    store.setSaveHistory(next);
    void useSettingsStore.getState().update('chatHistory', next);
    if (next) {
      for (const message of store.messages) {
        if (message.kind === 'text' && message.text) {
          void saveRoomMessage(code, message).catch(() => undefined);
        }
      }
      notifyRef.current('История чата сохраняется на этом телефоне');
    } else {
      notifyRef.current('История чата больше не сохраняется');
    }
  }, [code]);

  // ---------- Голос ----------

  const toggleMic = useCallback(() => {
    const client = clientRef.current;
    const engine = voiceEngineRef.current;
    if (!client || !engine || roomMediaStopped.current || pendingMic.current) return;
    if (!engine.active) {
      if (client.phase !== 'joined') return;
      client.setMicMuted(false);
      engine.setMuted(false);
      pendingMic.current = engine;
      setVoiceBusy(true);
      const isCurrent = () => !roomMediaStopped.current &&
        clientRef.current === client && voiceEngineRef.current === engine;
      void engine.start().then((stream) => {
        if (!isCurrent() || engine.stream !== stream) return;
        // При запросе выключить во время системного диалога захват сразу отпускаем.
        if (client.micMuted) {
          engine.setMuted(true);
          setVoiceActive(false);
          setVoiceMuted(true);
          return;
        }
        client.setMicMuted(false);
        engine.setMuted(false);
        client.attachVoice(stream);
        setVoiceActive(true);
        setVoiceMuted(false);
      }).catch((error: unknown) => {
        if (isCurrent()) notifyRef.current(describeVoiceError(error));
      }).finally(() => {
        if (pendingMic.current !== engine) return;
        pendingMic.current = null;
        if (isCurrent()) setVoiceBusy(false);
      });
      return;
    }
    const muted = !client.micMuted;
    if (muted) {
      const stream = engine.stream;
      client.setMicMuted(true);
      if (stream) client.detachVoice(stream);
      engine.setMuted(true);
      setVoiceActive(false);
    } else {
      client.setMicMuted(false);
      engine.setMuted(false);
    }
    setVoiceMuted(muted);
  }, []);

  // ---------- Этап 7: настройки, статистика и личка ----------

  // Ducking и age-gate меняются в настройках — применяем на лету.
  useEffect(() => {
    duckingRef.current?.setEnabled(settings.voiceDucking);
  }, [settings.voiceDucking]);

  useEffect(() => {
    void sendSiteCommand({ cmd: 'setAgeGate', on: settings.ageGate });
  }, [settings.ageGate]);

  // Статистика: сессия открывается при входе в комнату (phase = joined).
  useEffect(() => {
    if (snapshot.phase !== 'joined' || trackerRef.current) {
      return;
    }
    const peers = snapshot.members
      .filter((member) => member.userId !== identity.userId)
      .map((member) => ({ userId: member.userId, name: member.name }));
    const tracker = new SessionTracker({
      code,
      mode: snapshot.mode,
      isPlaying: () => playingRef.current,
      isMicOn: () => micOnRef.current,
    });
    trackerRef.current = tracker;
    void tracker.start(snapshot.hostUserId, peers);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.phase, snapshot.mode, snapshot.hostUserId, identity.userId, code]);

  useEffect(() => {
    const tracker = trackerRef.current;
    if (!tracker) {
      return;
    }
    void tracker.updatePeers(
      snapshot.members
        .filter((member) => member.userId !== identity.userId)
        .map((member) => ({ userId: member.userId, name: member.name })),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapshot.members, identity.userId]);

  // ---------- Жизненный цикл комнаты ----------

  useEffect(() => {
    useRoomStore.getState().reset();
    useRoomStore.getState().patch({
      code,
      role,
      mode: initialMode ?? 'site',
      phase: 'connecting',
      selfUserId: identity.userId,
      driverId: role === 'host' ? identity.userId : null,
      hostUserId: role === 'host' ? identity.userId : null,
      title: setup?.title?.trim() || `Комната ${code}`,
      limit: setup?.limit ?? (initialMode === 'stream' ? 3 : 4),
      closed: relayRoom || (setup?.closed ?? false),
      knock: setup?.knock ?? false,
      members: [
        {
          userId: identity.userId,
          peerId: '',
          name: profile.displayName,
          color: profile.nameColor,
          avatarHash: profile.avatarHash ?? undefined,
          joinedAt: Date.now(),
          host: role === 'host',
        },
      ],
    });

    // Бан-лист этапа 6: хост не пускает забаненных, гость помнит обидчика.
    void pruneBlocks()
      .then(() => listBlocks())
      .then((entries) => {
        blockedRef.current = new Set(entries.map((entry) => entry.userId));
      })
      .catch(() => undefined);

    useChatStore.getState().init(code, { saveHistory: settings.chatHistory });
    const activeChat = () => !roomMediaStopped.current && useChatStore.getState().roomCode === code;
    const loadingHistory = () => activeChat() && useChatStore.getState().saveHistory;
    void readSetting<unknown>(SETTINGS_KEYS.emojiRecent, []).then((recents) => {
      if (activeChat()) useChatStore.getState().setRecents(sanitizeRecent(recents));
    });

    if (settings.chatHistory) {
      void (async () => {
        const stored = await listRoomMessages(code);
        if (!loadingHistory()) return;
        const messages: ChatMessage[] = [];
        for (const row of stored) {
          const self = row.from === identity.userId;
          const base = {
            id: row.id,
            from: row.from,
            name: self ? profile.displayName : 'Друг',
            color: self ? profile.nameColor : '#9dbfb7',
            ts: row.ts,
            self,
          };
          if (row.kind === 'text') {
            messages.push({ ...base, kind: 'text', text: row.body });
            continue;
          }
          if (!row.imagePath) {
            continue;
          }
          const url = await mediaImageUrl(row.imagePath, { owned: true });
          const store = useChatStore.getState();
          if (url) {
            if (!loadingHistory() || store.images[row.id]) URL.revokeObjectURL(url);
            else store.setImage(row.id, url);
          }
          if (!loadingHistory()) return;
          if (store.images[row.id] || url) messages.push({ ...base, kind: 'image', imageId: row.id });
        }
        useChatStore.getState().loadMessages(messages);
      })();
    }

    // Age-gate: подсказка включается/выключается настройкой (этап 7).
    void sendSiteCommand({ cmd: 'setAgeGate', on: settings.ageGate });

    // Голос и ducking живут столько же, сколько комната.
    const engine = new VoiceEngine({
      onLocalEnded: (stream) => {
        if (roomMediaStopped.current || voiceEngineRef.current !== engine) return;
        clientRef.current?.detachVoice(stream);
        setVoiceActive(false);
        setVoiceLevel(0);
      },
      onLocal: (decision) => {
        setVoiceLevel(decision.level);
        duckingRef.current?.setSpeaking('self', decision.speaking);
        setSpeaking((prev) => {
          if (decision.speaking) {
            return prev.self === profile.displayName
              ? prev
              : { ...prev, self: profile.displayName };
          }
          if (!('self' in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next.self;
          return next;
        });
      },
      onRemote: (peerId, decision) => {
        const name = memberNameRef.current(peerId);
        duckingRef.current?.setSpeaking(peerId, decision.speaking);
        setSpeaking((prev) => {
          if (decision.speaking) {
            return prev[peerId] === name ? prev : { ...prev, [peerId]: name };
          }
          if (!(peerId in prev)) {
            return prev;
          }
          const next = { ...prev };
          delete next[peerId];
          return next;
        });
      },
    });
    voiceEngineRef.current = engine;
    duckingRef.current = new DuckingController({
      enabled: settings.voiceDucking,
      apply: (volume) => {
        if (modeRef.current === 'site') {
          siteRef.current.setVolume(volume);
        } else if (modeRef.current === 'stream' && role === 'guest') {
          remoteRef.current?.setVolume(volume);
        } else {
          localRef.current?.setVolume(volume);
        }
      },
    });

    const handleEvent = (event: RoomEvent) => {
      if (clientRef.current !== client) return;
      const store = useRoomStore.getState();
      switch (event.type) {
        case 'phase':
          if (event.phase === 'error') {
            stopRoomMedia();
            setRemoteStreams({});
            setVoiceActive(false);
          }
          store.patch({ phase: event.phase, ...(event.message ? { hint: event.message } : {}) });
          break;
        case 'strategy':
          store.patch({ strategy: event.strategy });
          break;
        case 'members':
          store.patch({ members: event.members });
          break;
        case 'meta':
          store.patch({
            title: event.meta.title,
            limit: event.meta.limit,
            closed: event.meta.closed,
            knock: event.meta.knock,
            mode: event.meta.mode,
          });
          break;
        case 'host-changed': {
          store.patch({ hostUserId: event.hostUserId, epoch: event.epoch });
          if (modeRef.current === 'site') {
            lastPublishedUrl.current = client.playback.src.url ?? '';
            lastLoadedUrl.current = '';
            guestSiteSyncUrl.current = '';
            if (!event.self) {
              queueLaunch.current = null;
              exitBrowse();
            }
          }
          if (event.self) {
            notifyRef.current('Вы теперь хост комнаты');
          } else {
            const host = store.members.find(
              (member) => member.userId === event.hostUserId,
            );
            notifyRef.current(`Хост комнаты теперь ${host?.name ?? 'друг'}`);
          }
          break;
        }
        case 'join-request': {
          const requests = useRoomStore
            .getState()
            .joinRequests.filter((item) => item.userId !== event.request.userId);
          store.patch({ joinRequests: [...requests, event.request] });
          notifyRef.current(`${event.request.name} просится в комнату`);
          break;
        }
        case 'join-cancelled':
          store.patch({ joinRequests: store.joinRequests.filter((item) => item.peerId !== event.peerId) });
          break;
        case 'join-decision':
          store.patch({
            joinRequests: useRoomStore
              .getState()
              .joinRequests.filter((item) => item.userId !== event.userId),
          });
          notifyRef.current(
            event.accepted
              ? `${event.name} в комнате`
              : `Вход ${event.name} отклонён`,
          );
          break;
        case 'moderation':
          notifyRef.current(
            event.action === 'ban'
              ? `${event.name} забанен`
              : `${event.name} исключён из комнаты`,
          );
          if (event.action === 'ban') {
            blockedRef.current.add(event.userId);
            void blockUser(
              event.userId,
              'забанен хостом комнаты',
              event.until !== undefined ? 'session' : 'forever',
            ).catch(() => undefined);
          }
          break;
        case 'kicked':
          endReasonRef.current = event.reason === 'banned' ? 'banned' : 'kick';
          store.patch({
            error:
              event.reason === 'banned'
                ? 'Хост забанил вас в этой комнате'
                : 'Хост исключил вас из комнаты',
          });
          if (event.reason === 'banned') {
            // Локально запоминаем, кто забанил: обратно не стучимся.
            blockedRef.current.add(event.by);
            void blockUser(event.by, 'забанил вас', 'session').catch(() => undefined);
          }
          break;
        case 'mute-request': {
          const client = clientRef.current;
          const engine = voiceEngineRef.current;
          const stream = engine?.stream;
          client?.setMicMuted(true);
          if (stream) client?.detachVoice(stream);
          engine?.setMuted(true);
          setVoiceActive(false);
          setVoiceMuted(true);
          notifyRef.current(`${event.name} попросил выключить микрофон`);
          break;
        }
        case 'joined': {
          modeRef.current = event.meta.mode;
          store.patch({
            phase: 'joined',
            mode: event.meta.mode,
            members: event.members,
            hostUserId: event.hostUserId,
            title: event.meta.title,
            limit: event.meta.limit,
            closed: event.meta.closed,
            knock: event.meta.knock,
            playback: event.state,
            stateReceivedAt: Date.now(),
            driverId: event.state.by,
            error: null,
          });
          onJoinedRef.current(code, event.meta.mode);
          if (event.meta.mode === 'stream') {
            // Поток мог прийти раньше welcome — не выбрасываем его.
            setStreamStarted(false);
            setStreamStopped(false);
            setStreamError(null);
            // Имя файла уже в state: зритель видит его до прихода потока.
            if (event.state.src.fileName) {
              const info: StreamStartData = {
                fileName: event.state.src.fileName,
                duration: event.state.src.duration,
                maxViewers: STREAM_MAX_VIEWERS,
                capture: 'direct',
              };
              streamInfoRef.current = info;
              setStreamInfo(info);
            }
          }
          if (event.meta.mode === 'site') {
            if (event.state.src.url) {
              lastPublishedUrl.current = event.state.src.url;
              if (!client.selfIsHost) {
                loadSiteOnce(event.state.src.url, true, event.state.src.player);
              }
            }
          } else if (role === 'guest' || localFileRef.current) {
            applyStateToLocal(event.state);
          }
          break;
        }
        case 'state': {
          store.patch({
            playback: event.state,
            driverId: event.state.by,
            stateReceivedAt: event.receivedAt,
            drift: event.drift,
          });
          if (
            !client.selfIsHost &&
            event.state.by === client.hostId &&
            event.state.src.mode === 'site' &&
            event.state.src.url
          ) {
            loadSiteOnce(event.state.src.url, false, event.state.src.player);
          }
          break;
        }
        case 'command':
          if (event.action.kind === 'rate') clearRateCorrection();
          applyRemote(event.action);
          break;
        case 'correction':
          if (modeRef.current !== 'site' || (!guestSiteSyncUrl.current && !queueLaunch.current)) {
            applyCorrection(event.action);
          }
          break;
        case 'site-url':
          if (!client.selfIsHost) {
            loadSiteOnce(event.url, false, client.playback.src.player);
          }
          break;
        case 'queue': {
          if (clientRef.current !== client) break;
          queueRef.current = { items: event.items, index: event.index };
          setQueue(event.items);
          break;
        }
        case 'hint':
          store.patch({ hint: event.message });
          break;
        case 'chat': {
          if (clientRef.current !== client) break;
          const chatState = useChatStore.getState();
          chatState.setNotice(null);
          chatState.addMessage(event.message);
          if (chatState.saveHistory) {
            void saveRoomMessage(code, event.message).catch(() => undefined);
          }
          break;
        }
        case 'reaction':
          useChatStore.getState().addReaction({
            emoji: event.emoji,
            from: event.from,
            name: event.name,
            x: typeof event.x === 'number' ? event.x : DEFAULT_REACTION_X,
            y: typeof event.y === 'number' ? event.y : DEFAULT_REACTION_Y,
            self: false,
          });
          break;
        case 'typing':
          if (clientRef.current === client) {
            useChatStore.getState().setTyping(event.from, event.name, event.on);
          }
          break;
        // ---------- Этап 7: друзья и личка прямо в комнате ----------
        case 'peer-ready': {
          // Пир авторизован: предлагаем всё, что накопилось в outbox.
          const client = clientRef.current;
          if (client) {
            void flushOutboxToPeer(client, identity.userId, event.userId);
            // Переотправляем фото после входа и реконнекта, только допущенному пиру.
            if (profile.avatarHash) {
              void readAvatarBytes(profile.avatarHash).then((bytes) => {
                if (!bytes || clientRef.current !== client || client.peerIdFor(event.userId) !== event.peerId) return;
                client.sendImage(
                  { bytes, mime: 'image/jpeg', w: 128, h: 128 },
                  { scope: 'avatar', to: event.peerId },
                );
              }).catch(() => undefined);
            }
          }
          break;
        }
        case 'friend-request':
        case 'friend-accepted':
        case 'friend-removed':
        case 'dm':
        case 'dm-ack':
        case 'dm-outbox':
        case 'dm-outbox-sync': {
          const client = clientRef.current;
          if (!client) {
            break;
          }
          const context: DmContext = {
            transport: client,
            selfUserId: identity.userId,
            identity,
            profile: {
              name: profile.displayName,
              color: profile.nameColor,
              avatarHash: profile.avatarHash,
            },
            notify: (text) => notifyRef.current(text),
            onChange: () => {
              void useFriendsStore.getState().refresh();
            },
          };
          void handleDmEvent(event, context);
          break;
        }
        case 'image-start': {
          if (clientRef.current !== client) break;
          if (event.info.scope === 'dm' || event.info.scope === 'avatar') {
            // Фото лички и аватары не попадают в чат комнаты.
            break;
          }
          const chatState = useChatStore.getState();
          chatState.setTransfer({
            id: event.info.id,
            direction: 'in',
            progress: event.info.received,
            total: event.info.size,
          });
          chatState.addMessage({
            id: event.info.id,
            from: '',
            name: 'Друг',
            color: '#9dbfb7',
            ts: Date.now(),
            kind: 'image',
            imageId: event.info.id,
            pending: true,
          });
          break;
        }
        case 'image-progress': {
          if (clientRef.current !== client) break;
          if (event.info.scope === 'dm' || event.info.scope === 'avatar') {
            break;
          }
          useChatStore.getState().setTransfer({
            id: event.info.id,
            direction: 'in',
            progress: event.info.received,
            total: event.info.size,
          });
          break;
        }
        case 'image': {
          if (clientRef.current !== client) break;
          if (event.scope === 'avatar') {
            // Аватар друга: кладём в кэш и обновляем только существующую
            // запись друга — из чужого аватара дружба не появляется.
            if (event.bytes.byteLength > 256 * 1024 || !event.from) {
              break;
            }
            void saveAvatar(event.bytes, event.mime).then(async (hash) => {
              if (!hash) {
                return;
              }
              await updateFriendAvatar(event.from, hash);
              await useFriendsStore.getState().refresh();
            });
            break;
          }
          if (event.scope === 'dm') {
            // Личное фото: кладём в файловый кэш и привязываем к dm-сообщению.
            void saveMediaImage(event.bytes, event.mime, event.w, event.h).then(
              async (saved) => {
                if (!saved) {
                  return;
                }
                rememberIncomingDmImage(event.id, saved.path);
                await attachDmImage(event.id, saved.path);
                await useFriendsStore.getState().refresh();
              },
            );
            break;
          }
          const chatState = useChatStore.getState();
          const url = imageUrlFromBytes(event.bytes, event.mime);
          chatState.setImage(event.id, url);
          chatState.clearTransfer(event.id);
          chatState.setNotice(null);
          // Сообщение могло появиться ещё на `image-start` — тогда обновляем его.
          chatState.updateMessage(event.id, {
            from: event.from,
            name: event.name,
            color: event.color,
            ts: event.ts,
            pending: false,
            failed: false,
          });
          const imageMessage: ChatMessage = {
            id: event.id,
            from: event.from,
            name: event.name,
            color: event.color,
            ts: event.ts,
            kind: 'image',
            imageId: event.id,
            pending: false,
          };
          chatState.addMessage(imageMessage);
          // Файловый кэш этапа 7: фото переживает перезапуск в истории.
          void saveMediaImage(event.bytes, event.mime, event.w, event.h).then(
            (saved) => {
              if (saved && useChatStore.getState().saveHistory) {
                void saveRoomMessage(code, imageMessage, saved.path).catch(
                  () => undefined,
                );
              }
            },
          );
          break;
        }
        case 'image-error': {
          if (clientRef.current !== client) break;
          if (event.scope === 'dm' || event.scope === 'avatar') {
            break;
          }
          const chatState = useChatStore.getState();
          chatState.clearTransfer(event.id);
          chatState.updateMessage(event.id, { pending: false, failed: true });
          chatState.setNotice(
            event.reason === 'checksum' || event.reason === 'size'
              ? 'Фото дошло с ошибкой — попробуйте отправить снова'
              : 'Фото не доставлено — повторите отправку',
          );
          break;
        }
        case 'voice-stream':
          setRemoteStreams((prev) => ({ ...prev, [event.peerId]: event.stream }));
          voiceEngineRef.current?.attachRemote(event.peerId, event.stream);
          break;
        case 'screen-stream':
          setRemoteStream(event.stream);
          setRemotePlaying(false);
          setStreamStarted(true);
          setStreamStopped(false);
          setStreamError(null);
          break;
        case 'stream-start':
          setStreamInfo(event.info);
          streamInfoRef.current = event.info;
          setStreamStarted(true);
          setStreamStopped(false);
          setStreamError(null);
          notifyRef.current(
            `Хост раздаёт ${event.info.fileName ?? 'файл'}${event.info.capture === 'canvas' ? ' (canvas-фоллбэк)' : ''}`,
          );
          break;
        case 'stream-stop':
          setRemoteStream(null);
          setRemotePlaying(false);
          setStreamStarted(false);
          setStreamStopped(true);
          break;
        case 'capability':
          if (!event.capability.canCapture) {
            setStreamError(
              'Хост не может раздавать видео на этом устройстве: файл не открылся',
            );
          }
          break;
        case 'error':
          endReasonRef.current = 'error';
          store.patch({ error: event.message });
          notifyRef.current(event.message);
          break;
        case 'closed':
          endReasonRef.current =
            typeof event.reason === 'string' && event.reason === 'host-left'
              ? 'host-left'
              : 'closed';
          stopRoomMedia();
          setRemoteStreams({});
          setVoiceActive(false);
          store.patch({ phase: 'closed' });
          if (closeTimer.current !== null) {
            window.clearTimeout(closeTimer.current);
          }
          closeTimer.current = window.setTimeout(() => {
            closeTimer.current = null;
            leave();
          }, 1800);
          break;
        case 'voice-ended':
        case 'peer-left':
          setRemoteStreams((prev) => {
            if (!(event.peerId in prev)) {
              return prev;
            }
            const next = { ...prev };
            delete next[event.peerId];
            return next;
          });
          voiceEngineRef.current?.detachRemote(event.peerId);
          if (event.type === 'voice-ended') break;
          if (event.userId) useChatStore.getState().setTyping(event.userId, '', false);
          if (
            useRoomStore.getState().mode === 'stream' &&
            event.userId === useRoomStore.getState().hostUserId
          ) {
            setRemoteStream(null);
            setRemotePlaying(false);
            setStreamStopped(true);
          }
          break;
        case 'debug':
          store.patch({ peerCount: event.peers, driverId: store.phase === 'joined' ? event.driverId : null });
          break;
        default:
          break;
      }
    };

    const client = new RoomClient({
      code,
      role,
      mode: initialMode ?? 'site',
      identity,
      profile: {
        name: profile.displayName,
        color: profile.nameColor,
        avatarHash: profile.avatarHash ?? undefined,
      },
      connect: async (strategy, roomId) => strategy === 'relay'
        ? (await import('../../net/relayRoom')).connectRelayRoom(roomId)
        : connectTrystero(strategy, roomId),
      onEvent: handleEvent,
      meta: {
        title: setup?.title,
        limit: setup?.limit,
        closed: setup?.closed,
        knock: setup?.knock,
      },
      password,
      isBanned: (userId) => blockedRef.current.has(userId),
      initialUrl: role === 'host' && (initialMode ?? 'site') === 'site' ? BLANK_URL : undefined,
    });
    clientRef.current = client;
    lastPublishedUrl.current = client.playback.src.url ?? '';
    void client.start();

    return () => {
      clientRef.current = null;
      stopRoomMedia();
      lobbyRef.current?.stop();
      lobbyRef.current = null;
      // stop идемпотентен; после ошибки входа канал тоже нужно закрыть.
      void client.stop(client.selfIsHost ? 'host-left' : 'left');
      if (correctionTimer.current !== null) {
        window.clearTimeout(correctionTimer.current);
        correctionTimer.current = null;
      }
      if (closeTimer.current !== null) {
        window.clearTimeout(closeTimer.current);
        closeTimer.current = null;
      }
      if (typingTimer.current !== null) {
        window.clearTimeout(typingTimer.current);
        typingTimer.current = null;
      }
      voiceEngineRef.current = null;
      duckingRef.current?.dispose();
      duckingRef.current = null;
      // Статистика: закрываем сессию причиной, которую запомнили обработчики.
      const tracker = trackerRef.current;
      trackerRef.current = null;
      void tracker?.stop(endReasonRef.current);
      resetAccent();
      useChatStore.getState().reset();
      useRoomStore.getState().reset();
    };
    // Параметры комнаты фиксируются при монтировании: смена кода — новый экран.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const quality = useSiteQuality({
    enabled: snapshot.mode === 'site' && snapshot.phase === 'joined' && !browse && !pipActive &&
      !site.status.fullscreen && site.status.video.found && !site.status.loading,
    pageUrl: site.status.url,
    syncEnabled: snapshot.mode === 'site' && snapshot.phase === 'joined' &&
      site.status.video.found && !site.status.loading,
    sourceKey: site.status.video.src,
    onEvent: site.onEvent,
    shared: true,
    canSelect: selfHost,
    preference: snapshot.playback?.src.url && sameSiteQueueUrl(snapshot.playback.src.url, site.status.url)
      ? snapshot.playback.src.quality : undefined,
    onSelect: (preference) => { clientRef.current?.publishSiteQuality(preference); },
    onNotice: (message) => notifyRef.current(message),
  });
  const dismissQuality = quality.dismiss;
  const qualityBusy = quality.state?.status === 'checking' || quality.state?.pending != null;

  // События страницы: действия пользователя на сайте уходят в комнату.
  useEffect(
    () =>
      site.onEvent((event) => {
        if (roomMediaStopped.current) return;
        if (event.browseId !== undefined) {
          const search = browseRef.current;
          const client = clientRef.current;
          if (!search || event.browseId !== search.id || !client?.selfIsHost) return;
          if (event.t === 'error' && typeof event.message === 'string') {
            notifyRef.current(event.message);
            return;
          }
          const selection = search.receive(event, Date.now());
          setCandidateHref(search.candidateHref);
          if (selection?.action === 'queue') {
            addQueueItem(selection.item);
          } else if (selection?.action === 'watch') {
            const item = selection.item;
            // Только здесь подтверждённый адрес становится источником комнаты.
            client.publishSource({ mode: 'site', url: item.url, player: item.player, duration: 0 }, {
              playing: false, time: 0, rate: 1, duration: 0,
            });
            beginSiteLaunch(item, search.id);
            syncQueueIndex(item.url);
          }
          return;
        }
        // Динамический акцент (§2.5): кадр из site-hook. Не требует авторизации
        // комнаты — цвет можно считать сразу, но вне комнаты он не применяется.
        if (event.t === 'page' && event.event === 'frame') {
          if (modeRef.current === 'site') {
            pushSiteFrame(event.data);
          }
          return;
        }
        if (event.t === 'room-fullscreen') {
          if (modeRef.current === 'site' && !browseRef.current) setFullscreen(true);
          return;
        }
        if (event.t === 'pip-mode') {
          const on = event.on === true;
          setPipActive(on);
          setAccentPip(on);
          if (on) {
            // В PiP панели не нужны: остаётся видео и строка сообщения.
            useChatStore.getState().setEmojiOpen(false);
            setWindowControls(false);
            setViewerImageId(null);
            setModerationOpen(false);
            setPlaybackSettingsOpen(false);
            setQueueOpen(false);
            exitBrowse();
          }
          return;
        }
        if (event.t === 'pip-action') {
          if (typeof event.code === 'string' && event.code !== code) return;
          const action = typeof event.action === 'string' ? event.action : '';
          const handlers = pipHandlers.current;
          if (action === 'toggle') {
            handlers.toggle();
          } else if (action === 'play') {
            handlers.play();
          } else if (action === 'pause') {
            handlers.pause();
          } else if (action === 'seek') {
            const position = typeof event.position === 'number' ? event.position : 0;
            handlers.seek(Math.max(0, position / 1000));
          } else if (action === 'mic') {
            handlers.mic();
          } else if (action === 'leave') {
            handlers.leave();
          }
          return;
        }
        if (event.t === 'error' && queueLaunch.current) queueLaunch.current = null;
        if (event.t === 'back-overlay') {
          if (dismissQuality()) return;
          if (playbackSettingsOpen) {
            setPlaybackSettingsOpen(false);
            return;
          }
          // Очередь поверх fullscreen: первый Back закрывает только меню.
          if (queueOpenRef.current) {
            setQueueOpen(false);
            return;
          }
          if (browseRef.current) {
            void goBackBrowseSite(browseRef.current.id);
            return;
          }
          if (fullscreenRef.current) {
            setFullscreen(false);
            return;
          }
          if (moderationOpen) {
            setModerationOpen(false);
            return;
          }
          if (viewerRef.current) {
            setViewerImageId(null);
            return;
          }
          const chatState = useChatStore.getState();
          if (chatState.emojiOpen) chatState.setEmojiOpen(false);
          return;
        }
        if (event.t !== 'page' || modeRef.current !== 'site') {
          return;
        }
        const store = useRoomStore.getState();
        if (store.phase !== 'joined') {
          return;
        }
        const data =
          typeof event.data === 'object' && event.data !== null
            ? (event.data as Record<string, unknown>)
            : {};
        if (event.event === 'note' && queueLaunch.current?.playRequested) queueLaunch.current = null;
        if (event.event !== 'video' || queueLaunch.current || guestSiteSyncUrl.current) return;
        const videoEvent = typeof data.event === 'string' ? data.event : '';
        if (data.found !== true || !videoEvent || videoEvent === 'selected' || videoEvent.startsWith('remote-')) return;
        if (Date.now() < applyingRemoteUntil.current) {
          if (videoEvent === 'ended') nextQueueRef.current();
          return;
        }
        const sample = videoDataSample(data);
        if (videoEvent === 'timeupdate' || videoEvent === 'playing') {
          const now = Date.now();
          if (now - lastCorrectionCheck.current >= 1000) {
            lastCorrectionCheck.current = now;
            clientRef.current?.checkCorrection(sample);
          }
        }
        const action = actionFromVideoEvent(videoEvent, data);
        if (action) {
          reportAction(action, sample);
        }
        // Autoplay мог быть заблокирован: убираем ролик и после ручного запуска.
        const client = clientRef.current;
        if (videoEvent === 'playing' && sample.playing && client?.selfIsHost &&
            canStartSitePlayback(client.playback.src.url ?? '', siteRef.current.status)) {
          client.confirmQueuePlayback();
        }
        // Очередь: по окончании ролика хост включает следующий.
        if (videoEvent === 'ended') {
          nextQueueRef.current();
        }
      }),
    [site.onEvent, reportAction, moderationOpen, playbackSettingsOpen, setQueueOpen, dismissQuality],
  );

  // Постоянный чат не перехватывает «Назад»; его временные панели — да.
  const captureBack = chat.emojiOpen || viewerImageId !== null ||
    moderationOpen || playbackSettingsOpen || queueOpen || quality.open || browse || fullscreen;
  useEffect(() => {
    siteRef.current.setBackCapture(captureBack);
  }, [captureBack]);
  useEffect(() => () => siteRef.current.setBackCapture(false), []);

  // «Печатает…» протухает само: чистим раз в секунду, пока мы в комнате.
  useEffect(() => {
    const timer = window.setInterval(() => {
      useChatStore.getState().pruneTyping();
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  // Хост публикует адрес сайта: обычная навигация внутри WebView тоже.
  useEffect(() => {
    if (snapshot.mode !== 'site' || snapshot.phase !== 'joined' || site.status.loading) return;
    const url = site.status.url;
    const client = clientRef.current;
    if (!client?.selfIsHost || !url || !/^(https?|file):\/\//i.test(url)) return;
    const launch = queueLaunch.current;
    if (launch) {
      // Не публикуем старый документ, пока WebView ещё переключается на ролик.
      if (sameSiteQueueUrl(url, launch.url) || url === launch.previousUrl) return;
      queueLaunch.current = null;
    }
    if (sameSiteQueueUrl(url, lastPublishedUrl.current)) return;
    lastPublishedUrl.current = url;
    client.publishSiteUrl(url, site.status.video.found ? site.status.video : undefined);
    syncQueueIndex(url);
  }, [selfHost, site.status.loading, site.status.url, site.status.video, snapshot.mode, snapshot.phase]);

  // Запускаем выбранный плеер даже до метаданных: Android может ждать play(),
  // прежде чем показать размеры. Позицию/скорость выравниваем уже после метаданных.
  useEffect(() => {
    const client = clientRef.current;
    const { video, loading } = site.status;
    if (!client || snapshot.mode !== 'site' || snapshot.phase !== 'joined' || loading) return;
    if (client.selfIsHost) {
      const launch = queueLaunch.current;
      if (!launch || !canStartSitePlayback(launch.url, site.status)) return;
      if (video.found && video.playing) {
        queueLaunch.current = null;
        if (launch.replay) client.publishAction({ kind: 'seek', t: video.time }, video);
        client.publishAction({ kind: 'play' }, video);
        client.confirmQueuePlayback();
      } else if (!video.playing && !launch.playRequested) {
        launch.playRequested = true;
        site.applyPlayback({ kind: 'play' });
      }
      return;
    }
    if (!video.found) {
      const target = guestSiteSyncUrl.current;
      const source = `${target}|${video.src}`;
      if (client.playback.playing && sameSiteQueueUrl(client.playback.src.url ?? '', target) &&
        canStartSitePlayback(target, site.status) && !video.playing && guestStartupSource.current !== source) {
        guestStartupSource.current = source;
        site.applyPlayback({ kind: 'play' });
      }
      return;
    }
    const now = Date.now();
    const actions = planSiteAlignment(
      guestSiteSyncUrl.current, site.status, client.playback, snapshot.stateReceivedAt || now, now,
    );
    if (actions === null) return;
    guestSiteSyncUrl.current = '';
    for (const action of actions) applyRemote(action);
  }, [applyRemote, selfHost, site, snapshot.mode, snapshot.phase, snapshot.stateReceivedAt]);

  // Системный back на корне истории сайта выходит из комнаты.
  useEffect(() => {
    if (site.status.backRootAt > backAtMount.current) {
      backAtMount.current = site.status.backRootAt;
      if (dismissQuality()) return;
      if (playbackSettingsOpen) {
        setPlaybackSettingsOpen(false);
        return;
      }
      if (queueOpenRef.current) {
        setQueueOpen(false);
        return;
      }
      if (browseRef.current) {
        exitBrowse();
        return;
      }
      leave();
    }
  }, [site.status.backRootAt, leave, dismissQuality, playbackSettingsOpen]);

  const stopHostStream = useCallback(
    (reason: 'host-stop' | 'error' | 'ended' = 'host-stop') => {
      setHostStreaming(false);
      const engine = streamEngineRef.current;
      streamEngineRef.current = null;
      engine?.stop();
      const client = clientRef.current;
      if (client) {
        client.publishStreamStop(reason);
        client.detachScreen();
      }
    },
    [],
  );

  const startHostStream = useCallback(
    async (video: HTMLVideoElement | null, file: LocalFile, duration: number) => {
      const client = clientRef.current;
      if (!client || role !== 'host' || modeRef.current !== 'stream') {
        return;
      }
      if (!video) {
        notifyRef.current('Плеер не готов: выберите файл ещё раз');
        return;
      }
      stopHostStream('host-stop');
      const engine = new StreamEngine();
      streamEngineRef.current = engine;
      try {
        const result = await engine.start(video);
        if (streamEngineRef.current !== engine) {
          // Комнату закрыли или выбрали другой файл, пока шёл захват.
          engine.stop();
          return;
        }
        // Если браузер уже разрешил звук — включаем; иначе сделаем это на play.
        engine.resumeAudio();
        setHostStreaming(true);
        setStreamError(null);
        client.attachScreen(result.stream);
        const info: StreamStartData = {
          fileName: file.name,
          duration: duration || 0,
          maxViewers: STREAM_MAX_VIEWERS,
          capture: result.kind,
        };
        streamInfoRef.current = info;
        setStreamInfo(info);
        client.publishStreamStart(info);
        client.publishCapability({
          canCapture: true,
          maxViewers: STREAM_MAX_VIEWERS,
          capture: result.kind,
        });
        notifyRef.current(
          `Раздача началась · ${captureLabel(result.kind)} · ${viewersLabel(
            Math.max(0, useRoomStore.getState().members.length - 1),
          )}`,
        );
      } catch (error: unknown) {
        if (streamEngineRef.current !== engine) {
          return;
        }
        streamEngineRef.current = null;
        engine.stop();
        setHostStreaming(false);
        const message = describeCaptureError(error);
        setStreamError(message);
        notifyRef.current(message);
        client.publishCapability({ canCapture: false, maxViewers: 0 });
      }
    },
    [role, stopHostStream],
  );

  const pickFile = useCallback(
    (file: File) => {
      clearRateCorrection();
      // Смена файла в режиме B: старую раздачу гасим до подмены blob-URL.
      if (modeRef.current === 'stream' && role === 'host') {
        stopHostStream('host-stop');
        streamInfoRef.current = null;
        setStreamInfo(null);
        setStreamStarted(false);
        setStreamStopped(false);
        setStreamError(null);
        if (isMkvName(file.name)) {
          notifyRef.current(STREAM_MKV_WARNING);
        } else {
          notifyRef.current(STREAM_VIEWER_WARNING);
        }
      }
      const previous = localFileRef.current;
      if (previous) {
        URL.revokeObjectURL(previous.url);
      }
      const next: LocalFile = {
        name: file.name,
        size: file.size,
        url: URL.createObjectURL(file),
      };
      localFileRef.current = next;
      setLocalFile(next);
      setLocalView({ ...EMPTY_VIEW });
      if (modeRef.current !== 'stream') {
        notifyRef.current(`Файл выбран: ${file.name}`);
      }
    },
    [clearRateCorrection, role, stopHostStream],
  );

  // Освобождаем blob-URL и захват при размонтировании.
  useEffect(
    () => () => {
      streamEngineRef.current?.stop();
      streamEngineRef.current = null;
      const file = localFileRef.current;
      if (file) {
        URL.revokeObjectURL(file.url);
      }
      for (const prepared of preparedRef.current.values()) {
        URL.revokeObjectURL(prepared.previewUrl);
      }
      preparedRef.current.clear();
      for (const cancel of preparingPhotos.current.values()) cancel();
      preparingPhotos.current.clear();
      photoSources.current.clear();
    },
    [],
  );

  const onMetadata = useCallback(
    (duration: number) => {
      const file = localFileRef.current;
      if (!file) {
        return;
      }
      const sample: PlaybackSample = {
        playing: false,
        time: 0,
        rate: 1,
        duration: duration || 0,
      };
      if (modeRef.current === 'stream' && role === 'host') {
        clientRef.current?.publishSource(
          {
            mode: 'stream',
            fileName: file.name,
            size: file.size,
            duration: duration || 0,
          },
          sample,
        );
        void startHostStream(localRef.current?.video() ?? null, file, duration);
        setLocalView((current) => ({
          ...current,
          found: true,
          duration: duration || current.duration,
        }));
        return;
      }
      // Выбор своего файла не перехватывает управление у действующего ведущего.
      const client = clientRef.current;
      const remote = client?.playback;
      if (client && remote && (remote.by === identity.userId || (client.selfIsHost && !remote.src.fileName))) {
        client.publishSource(
          {
            mode: 'local',
            fileName: file.name,
            size: file.size,
            duration: duration || 0,
          },
          sample,
        );
      } else if (remote && remote.by !== identity.userId) {
        applyStateToLocal(remote);
      }
      setLocalView((current) => ({
        ...current,
        found: true,
        duration: duration || current.duration,
      }));
      notifyRef.current('Файл готов — время синхронизируется');
    },
    [applyStateToLocal, identity.userId, role, startHostStream],
  );

  const onPlayed = useCallback(() => {
    streamEngineRef.current?.resumeAudio();
  }, []);

  const onProgress = useCallback((view: PlaybackView) => {
    setLocalView(view);
    if (!view.found || Date.now() < applyingRemoteUntil.current) {
      return;
    }
    if (useRoomStore.getState().phase !== 'joined') {
      return;
    }
    const now = Date.now();
    if (now - lastCorrectionCheck.current < 1000) {
      return;
    }
    lastCorrectionCheck.current = now;
    clientRef.current?.checkCorrection({
      playing: view.playing,
      time: view.time,
      rate: view.rate,
      duration: view.duration,
    });
  }, []);

  const onLocalUserAction = useCallback(
    (action: PlaybackAction, sample: PlaybackSample) => {
      reportAction(action, sample);
    },
    [reportAction],
  );

  const siteVideo = site.status.video;
  const roomFull = snapshot.members.length >= snapshot.limit;
  const streamViewer = snapshot.mode === 'stream' && !selfHost;

  const moderateKick = (userId: string) => {
    if (clientRef.current?.kick(userId)) {
      notifyRef.current('Участник исключён');
    }
  };

  const moderateBan = (userId: string, scope: 'session' | 'forever') => {
    const until = scope === 'session' ? Date.now() + BAN_SESSION_MS : undefined;
    if (clientRef.current?.ban(userId, 'host-ban', until)) {
      blockedRef.current.add(userId);
      notifyRef.current(
        scope === 'forever' ? 'Участник забанен навсегда' : 'Участник забанен на сессию',
      );
    }
  };

  const moderateMute = (userId: string) => {
    clientRef.current?.requestMute(userId);
    notifyRef.current('Запрос на мут отправлен');
  };

  const moderateTransfer = (userId: string) => {
    clientRef.current?.transferHost(userId);
    setModerationOpen(false);
    notifyRef.current('Хост передан участнику');
  };

  const updateMeta = (patch: RoomMetaPayload) => {
    if (!clientRef.current?.updateRoomMeta(patch)) {
      notifyRef.current('Не удалось изменить настройки комнаты');
    }
  };

  const closeRoom = () => {
    clientRef.current?.closeRoom();
    setModerationOpen(false);
  };

  const acceptJoin = (userId: string) => {
    clientRef.current?.acceptJoin(userId);
  };

  const denyJoin = (userId: string) => {
    clientRef.current?.denyJoin(userId);
  };

  // Карточка в лобби живёт фоном, пока комната открыта и есть места (§4.8).
  useEffect(() => {
    if (relayRoom || !selfHost || snapshot.phase !== 'joined' || snapshot.closed || roomFull) {
      const publisher = lobbyRef.current;
      lobbyRef.current = null;
      if (publisher) {
        if (snapshot.closed || roomFull) {
          publisher.remove();
        } else {
          publisher.stop();
        }
      }
      return;
    }
    if (!lobbyRef.current) {
      const publisher = new LobbyPublisher({
        identity,
        connect: (strategy) => connectTrystero(strategy, LOBBY_ROOM_ID),
        onEvent: (event) => {
          if (event.type === 'error') {
            notifyRef.current(event.message);
          }
        },
        card: () => {
          const state = useRoomStore.getState();
          return {
            code,
            title: state.title || `Комната ${code}`,
            mode: state.mode,
            closed: state.closed,
            limit: state.limit,
            count: state.members.length,
            hasPassword: Boolean(password),
            knock: state.knock,
            hostUserId: identity.userId,
          };
        },
      });
      lobbyRef.current = publisher;
      void publisher.start();
      return;
    }
    lobbyRef.current.update();
  }, [
    relayRoom,
    selfHost,
    snapshot.phase,
    snapshot.closed,
    snapshot.members.length,
    snapshot.limit,
    snapshot.title,
    roomFull,
    identity,
    code,
    password,
  ]);

  const hostViewers = Math.max(0, snapshot.members.length - 1);
  const streamFile =
    streamInfo?.fileName ?? snapshot.playback?.src.fileName ?? localFile?.name ?? null;
  const streamPlayback = snapshot.playback;
  const streamTime =
    streamPlayback && streamPlayback.src.mode === 'stream'
      ? projectState(streamPlayback, snapshot.stateReceivedAt || Date.now(), Date.now())
      : 0;
  const view: PlaybackView =
    snapshot.mode === 'site'
      ? {
          found: siteVideo.found,
          playing: siteVideo.playing,
          time: siteVideo.time,
          duration: siteVideo.duration,
          rate: siteVideo.rate,
        }
      : snapshot.mode === 'stream'
        ? {
            found: remoteStream !== null || streamStarted || Boolean(localFile),
            playing: streamViewer
              ? remotePlaying || streamPlayback?.playing === true
              : localView.playing,
            time: streamViewer ? streamTime : localView.time,
            duration: streamPlayback?.src.duration ?? localView.duration,
            rate: streamPlayback?.rate ?? localView.rate,
          }
        : localView;

  const found =
    snapshot.mode === 'site'
      ? siteVideo.found
      : snapshot.mode === 'stream'
        ? streamViewer
          ? remoteStream !== null
          : Boolean(localFile) && localView.found
        : Boolean(localFile) && localView.found;

  // Экран не гаснет, пока комната открыта и идёт воспроизведение (этап 4).
  useEffect(() => {
    void setKeepScreenOn(snapshot.phase === 'joined' && view.playing);
  }, [snapshot.phase, view.playing]);

  // Пауза сохраняет палитру текущего кадра.
  useEffect(() => {
    playingRef.current = view.playing;
    micOnRef.current = voiceActive && !voiceMuted;
    document.documentElement.dataset.hwAmbientPlaying = String(view.playing);
  }, [view.playing, voiceActive, voiceMuted]);

  // Новая подсказка age-gate снова показывается, даже если прошлую скрыли.
  useEffect(() => {
    setAgeGateHidden(false);
  }, [site.status.ageGate?.at]);

  const applyAndReport = (action: PlaybackAction) => {
    if (roomMediaStopped.current || !found || streamViewer) {
      return;
    }
    if (snapshot.mode === 'site') {
      if (siteRef.current.status.loading || guestSiteSyncUrl.current) return;
      siteRef.current.applyPlayback(action);
    } else {
      // UI/медиасессия получают подтверждённое состояние из событий <video>.
      if (action.kind === 'play') onPlayed();
      localRef.current?.apply(action);
    }
    reportAction(action, sampleFromView(view, action));
  };

  const togglePlay = () => {
    applyAndReport({ kind: view.playing ? 'pause' : 'play' });
  };

  // Кнопки PiP, уведомления и медиаплеера вызывают те же обработчики, что и панель.
  pipHandlers.current = {
    toggle: togglePlay,
    play: () => applyAndReport({ kind: 'play' }),
    pause: () => applyAndReport({ kind: 'pause' }),
    seek: (seconds) => applyAndReport({ kind: 'seek', t: seconds }),
    mic: toggleMic,
    leave,
  };

  const seekBy = (seconds: number) => {
    if (!found) {
      return;
    }
    const duration = view.duration > 0 ? view.duration : Number.POSITIVE_INFINITY;
    const target = Math.min(duration, Math.max(0, view.time + seconds));
    applyAndReport({ kind: 'seek', t: target });
  };

  const syncToMe = () => {
    const client = clientRef.current;
    if (!client || streamViewer) {
      return;
    }
    client.takeover({
      playing: view.playing,
      time: view.time,
      rate: view.rate,
      duration: view.duration,
    });
    notifyRef.current('Теперь ваше время — главное');
  };

  const requestResync = () => {
    clientRef.current?.requestResync();
    notifyRef.current('Запросили состояние у ведущего');
  };

  /** Кнопка PiP в шапке: то же, что жест «домой» на Android 12+. */
  const enterPipMode = useCallback(() => {
    void enterPip().then((result) => {
      if (!result.ok) {
        notifyRef.current(result.error ?? 'PiP недоступен на этом устройстве');
        return;
      }
      useChatStore.getState().setEmojiOpen(false);
      setWindowControls(false);
      setViewerImageId(null);
    });
  }, []);

  const openSite = (input: string) => {
    const client = clientRef.current;
    if (!client?.selfIsHost || client.phase !== 'joined') return;
    const url = normalizeUrl(input);
    if (!url) {
      notifyRef.current('Не понял адрес сайта');
      return;
    }
    queueLaunch.current = null;
    clearRateCorrection();
    lastPublishedUrl.current = url;
    client.publishSiteUrl(url);
    syncQueueIndex(url);
    void siteRef.current.openUrl(url);
  };

  const copyLink = async () => {
    const link = roomLink(code);
    try {
      await navigator.clipboard.writeText(link);
      notifyRef.current('Ссылка скопирована');
    } catch {
      notifyRef.current(link);
    }
  };

  const copyPlayerDiagnostics = async (): Promise<void> => {
    const native = await siteDiagnostics();
    const { loading, hookReady, video } = siteRef.current.status;
    const report = JSON.stringify({ app: __APP_VERSION__, role: selfHost ? 'host' : 'guest',
      loading, hookReady, video: { found: video.found, count: video.count, playing: video.playing,
        width: video.width, height: video.height, hasSource: !!video.src }, native }, null, 2);
    try {
      await navigator.clipboard.writeText(report);
      notifyRef.current('Сведения о плеере скопированы');
    } catch {
      notifyRef.current('Не удалось скопировать сведения о плеере');
    }
  };

  // ---------- Этап 8: видео-окно, полноэкранный поиск и очередь ----------

  const publishQueueState = (items: QueueItem[]): boolean => {
    const index = Math.max(0, siteQueueIndex(items, lastPublishedUrl.current, clientRef.current?.playback.src.player ?? null));
    return clientRef.current?.publishQueue(items, index) === true;
  };

  const syncQueueIndex = (url: string): void => {
    const { items, index } = queueRef.current;
    const active = Math.max(0, siteQueueIndex(items, url, clientRef.current?.playback.src.player ?? null));
    if (active !== index) clientRef.current?.publishQueue(items, active);
  };

  const addQueueItem = (item: QueueItem): void => {
    if (!clientRef.current?.selfIsHost || modeRef.current !== 'site') return;
    const result = appendSiteQueueItem(queueRef.current.items, item);
    if (result.status === 'added') {
      if (publishQueueState(result.items)) notifyRef.current(`Добавлено в очередь: ${result.items.length}`);
    } else if (result.status === 'full') {
      notifyRef.current('Очередь заполнена — удалите один из роликов');
    } else if (result.status === 'duplicate') {
      notifyRef.current('Это видео уже в очереди');
    } else {
      notifyRef.current('Не понял адрес страницы с видео');
    }
  };

  const addCurrentToQueue = (): void => {
    const { video, loading, url, title } = siteRef.current.status;
    if (!video.found || loading || browseRef.current || queueLaunch.current) {
      notifyRef.current('Сначала откройте видео на сайте');
      return;
    }
    addQueueItem({ url, title, player: clientRef.current?.playback.src.player });
  };

  const beginSiteLaunch = (item: QueueItem, adoptBrowseId?: string): void => {
    queueLaunch.current = {
      url: item.url,
      previousUrl: urlRef.current,
      playRequested: false,
      replay: sameSiteQueueUrl(item.url, lastPublishedUrl.current),
    };
    lastPublishedUrl.current = item.url;
    setQueueOpen(false);
    // Источник уже передан участникам до запуска в WebView плеера.
    void siteRef.current.openUrl(item.url, item.player, adoptBrowseId).then((opened) => {
      if (adoptBrowseId && browseRef.current?.id !== adoptBrowseId) return;
      if (opened) {
        if (adoptBrowseId) exitBrowse();
      } else {
        queueLaunch.current = null;
        notifyRef.current('Не удалось открыть выбранный плеер. Повторите выбор видео.');
      }
    }).catch(() => {
      queueLaunch.current = null;
      notifyRef.current('Не удалось открыть выбранный плеер. Повторите выбор видео.');
    });
    notifyRef.current(`Открываем: ${item.title}`);
  };

  const playQueueIndex = (index: number): void => {
    const item = clientRef.current?.selectQueueItem(index);
    // Автопереход по окончании видео не должен закрывать открытый поиск.
    if (item) beginSiteLaunch(item);
  };

  nextQueueRef.current = () => {
    if (!clientRef.current?.selfIsHost || queueLaunch.current) return;
    const next = nextSiteQueueIndex(queueRef.current.items, lastPublishedUrl.current || urlRef.current,
      clientRef.current?.playback.src.player ?? null);
    if (next >= 0) playQueueIndex(next);
  };

  const removeQueueIndex = (index: number): void => {
    const { items } = queueRef.current;
    if (items[index]) publishQueueState(items.filter((_, itemIndex) => itemIndex !== index));
  };

  const clearQueue = (): void => {
    publishQueueState([]);
  };

  const openYoutubeBrowse = (): void => {
    const search = browseRef.current;
    if (!search || !clientRef.current?.selfIsHost) return;
    search.clearCandidate();
    setCandidateHref(null);
    void openBrowseSite(search.id, YOUTUBE_URL);
  };

  /** Поиск закрывает вид плеера, но не его WebView, звук или синхронизацию. */
  const enterBrowse = (): void => {
    if (modeRef.current !== 'site' || browseRef.current || roomMediaStopped.current) return;
    const client = clientRef.current;
    if (!client?.selfIsHost) {
      notifyRef.current('Ссылку выбирает хост комнаты');
      return;
    }
    if (client.phase !== 'joined') {
      notifyRef.current('Дождитесь подключения к комнате');
      return;
    }
    const search = new SiteBrowseSession(crypto.randomUUID());
    browseRef.current = search;
    setCandidateHref(null);
    setBrowse(true);
    setFullscreen(false);
    setWindowControls(false);
    setQueueOpen(false);
    setModerationOpen(false);
    setViewerImageId(null);
    useChatStore.getState().setEmojiOpen(false);
    void openBrowseSite(search.id, GOOGLE_URL, true).then((opened) => {
      if (browseRef.current !== search || roomMediaStopped.current) return;
      if (!opened) {
        exitBrowse();
        notifyRef.current('Не удалось открыть поиск');
      }
    });
  };

  const confirmBrowse = (action: BrowseQueueIntent['action']): void => {
    const search = browseRef.current;
    if (!search || !clientRef.current?.selfIsHost) return;
    const href = search.request(action, Date.now());
    if (href) void confirmBrowseSite(search.id, href);
  };

  /** Закрываем только поисковый WebView: текущий ролик не нужно восстанавливать. */
  const exitBrowse = (): void => {
    const search = browseRef.current;
    if (!search) return;
    browseRef.current = null;
    void closeBrowseSite(search.id);
    setCandidateHref(null);
    setBrowse(false);
  };

  const handleWindowRect = useCallback((rect: VideoWindowRect | null): void => {
    if (roomMediaStopped.current || modeRef.current !== 'site' || browseRef.current) return;
    if (!rect) {
      // Don't punch a hole for a collapsed box, or expose the whole site by clearing the native clip.
      setWindowRect(null);
      return;
    }
    setWindowRect((previous) => previous?.x === rect.x && previous.y === rect.y &&
      previous.w === rect.w && previous.h === rect.h ? previous : rect);
    const radius = fullscreenRef.current ? 0 : WINDOW_RADIUS;
    const frame = siteWindowRect(rect, window.devicePixelRatio, window.visualViewport);
    const signature = `${frame.x}:${frame.y}:${frame.w}:${frame.h}:${radius}:${frame.dpr}`;
    if (signature === lastWindowSig.current) return;
    lastWindowSig.current = signature;
    // The native player keeps the latest rect across documents; hook-ready never replays old React layout.
    void sendSiteCommand({ cmd: 'setWindow', on: true, ...frame, radius });
  }, []);

  const { cancel: holdWindowControls, restart: restartWindowControls } = useMemo(() =>
    createPlaybackControlsTimer(() => {
      dismissQuality();
      setPlaybackSettingsOpen(false);
      setWindowControls(false);
    }), [dismissQuality]);

  useEffect(() => {
    if (!windowControls || !quality.open) return;
    // Let a probe or selection finish before counting idle time in its menu.
    if (qualityBusy) holdWindowControls();
    else restartWindowControls();
  }, [windowControls, quality.open, qualityBusy, holdWindowControls, restartWindowControls]);

  const toggleWindowControls = (): void => {
    if (!found) return;
    holdWindowControls();
    dismissQuality();
    setPlaybackSettingsOpen(false);
    setWindowControls(!windowControls);
    if (!windowControls) restartWindowControls();
  };

  const playbackActions: PlaybackControlActions = {
    settingsOpen: playbackSettingsOpen,
    onSettingsOpenChange: setPlaybackSettingsOpen,
    onSeekTo: (seconds) => applyAndReport({ kind: 'seek', t: seconds }),
    onSeekBy: seekBy,
    onRate: (rate) => applyAndReport({ kind: 'rate', rate }),
    onSyncToMe: snapshot.phase === 'joined' && found && !streamViewer ? syncToMe : undefined,
    onHold: holdWindowControls,
    onInteract: qualityBusy ? holdWindowControls : restartWindowControls,
  };

  // PiP: панелей нет — не гоняем зоны касания в Kotlin каждую секунду.
  useEffect(() => {
    setRegionSyncPaused(pipActive);
    return () => setRegionSyncPaused(false);
  }, [pipActive]);

  useEffect(() => {
    // Keep the fullscreen request across PiP; Android applies it only in the expanded window.
    void setVideoFullscreen(fullscreen && !browse);
    if (fullscreen) useChatStore.getState().setEmojiOpen(false);
  }, [fullscreen, browse]);

  useEffect(() => holdWindowControls, [holdWindowControls]);

  useEffect(() => {
    if (windowControls) return;
    holdWindowControls();
    dismissQuality();
    setPlaybackSettingsOpen(false);
  }, [windowControls, holdWindowControls, dismissQuality]);

  const showRoomPanels = !pipActive && !browse && !fullscreen;
  const connected = snapshot.phase === 'joined';
  const siteStandby = snapshot.mode === 'site' && isSiteStandby(site.status);
  const showSiteStage = !siteStandby || !showRoomPanels || !connected;
  const unavailable = snapshot.phase === 'unavailable';
  const waiting = snapshot.phase === 'connecting' || snapshot.phase === 'waiting' || snapshot.phase === 'reconnecting';
  const lastMessage = chat.messages.length > 0 ? (chat.messages[chat.messages.length - 1] ?? null) : null;
  const typingNames = Object.values(chat.typing).map((peer) => peer.name);
  const speakingNames = Object.values(speaking);
  const viewerUrl = viewerImageId ? chat.images[viewerImageId] : undefined;

  return (
    <div
      ref={roomRef}
      className={`hw-app hw-app--room hw-app--${snapshot.mode}${
        pipActive ? ' hw-app--pip' : ''
      }${browse ? ' hw-app--browsing' : ''}${fullscreen ? ' hw-app--fullscreen' : ''}`}
    >
      {/* Закрываем сайт зелёным фоном: прозрачным остаётся только окно видео.
          В поиске сайт показывается целиком, поэтому фон не рендерим. */}
      {snapshot.mode === 'site' && !pipActive && !browse && !fullscreen && (
        <RoomBackdrop hole={connected && siteVideo.found ? windowRect : null} />
      )}

      {!pipActive && !browse && !fullscreen && (
        <RoomBar
          code={code}
          title={snapshot.title}
          phase={snapshot.phase}
          memberCount={snapshot.members.length}
          limit={snapshot.limit}
          pendingCount={snapshot.joinRequests.length}
          hint={snapshot.hint}
          error={snapshot.error}
          onLeave={leave}
          onCopy={() => void copyLink()}
          onResync={requestResync}
          onOpenMembers={() => setModerationOpen(true)}
          onPip={enterPipMode}
          pipAvailable={pipSupported && settings.pipEnabled && found}
        />
      )}

      {!pipActive && !browse && !fullscreen && selfHost && (
        <JoinRequests
          requests={snapshot.joinRequests}
          onAccept={acceptJoin}
          onDeny={denyJoin}
        />
      )}

      {!pipActive && !browse && !fullscreen && snapshot.mode === 'stream' && role === 'host' && (
        <div className="hw-streambar" aria-live="polite">
          <Icon name="broadcast" size={16} />
          <span className="hw-streambar-text">
            {streamStatusLine({
              streaming: hostStreaming,
              viewers: hostViewers,
              error: streamError,
            })}
          </span>
          <span className="hw-streambar-hint">
            {hostStreaming
              ? `${captureLabel(streamInfo?.capture ?? null)} · до ${STREAM_MAX_VIEWERS} зрителей`
              : 'Выберите файл — зрители получат видео напрямую'}
          </span>
        </div>
      )}

      <div
        className={`hw-mid${pipActive ? ' hw-mid--pip' : ''}${
          fullscreen ? ' hw-mid--fullscreen' : ''
        }${showRoomPanels ? ' hw-mid--with-chat' : ''}`}
      >
        <div className="hw-room-media">
          {/* На пустом документе эта строка заменяет и навигацию, и пустую сцену. */}
          {showRoomPanels && snapshot.mode === 'site' && (!siteStandby || connected) && (
            <TopBar
              status={site.status}
              zonesOpen={zonesOpen}
              onOpen={openSite}
              onTestPage={() => openSite(TEST_PAGE_URL)}
              onYoutube={() => openSite(YOUTUBE_URL)}
              onNav={(action) => {
                queueLaunch.current = null;
                site.nav(action);
              }}
              onToggleZones={onToggleZones}
              onSearch={enterBrowse}
              onQueue={() => setQueueOpen(true)}
              queueCount={queue.length}
              compact
              addressLocked={!selfHost}
            />
          )}

          {snapshot.mode === 'site' ? showSiteStage && (
            <main
              className={`hw-stage${
                browse ? ' hw-stage--browse' : ' hw-stage--window'
              }`}
            >
              {!pipActive && !browse && waiting && (
                <div className="hw-roomwait" data-hw-region="roomwait" role="status">
                  <span className="hw-spinner" aria-hidden="true" />
                  <strong>
                    {snapshot.phase === 'reconnecting' ? 'Переподключаемся…' :
                      selfHost ? 'Открываем комнату…' :
                      snapshot.phase === 'waiting' ? 'Ждём ответа хоста' : 'Ищем хоста комнаты…'}
                  </strong>
                  <span>Код {code}</span>
                </div>
              )}
              {!pipActive && !browse && connected && (
                <VideoWindow
                  found={siteVideo.found}
                  videoWidth={siteVideo.width}
                  videoHeight={siteVideo.height}
                  playing={view.playing}
                  time={view.time}
                  duration={view.duration}
                  rate={view.rate}
                  title={sitePageLabel(site.status)}
                  isHost={selfHost}
                  viewOnly={false}
                  controlsOpen={windowControls}
                  browserAvailable={selfHost}
                  fullscreen={fullscreen}
                  onRect={handleWindowRect}
                  onTap={found ? toggleWindowControls : enterBrowse}
                  onToggleControls={toggleWindowControls}
                  onTogglePlay={togglePlay}
                  playbackActions={playbackActions}
                  onSearch={enterBrowse}
                  quality={quality}
                  onToggleFullscreen={() => setFullscreen((value) => !value)}
                />
              )}
            </main>
          ) : snapshot.mode === 'stream' && streamViewer ? (
            <RemoteStreamPlayer
              ref={remoteRef}
              stream={roomMediaStopped.current ? null : remoteStream}
              fileName={streamFile ?? undefined}
              started={streamStarted}
              stopped={streamStopped}
              error={streamError}
              hostName={
                snapshot.members.find((member) => member.userId === snapshot.hostUserId)?.name
              }
              onNotice={(text) => notifyRef.current(text)}
              onVideoState={(state) => {
                setRemotePlaying(state.playing);
                setRemoteDimensions((current) =>
                  current.width === state.width && current.height === state.height
                    ? current
                    : { width: state.width, height: state.height },
                );
              }}
            />
          ) : (
            <LocalPlayer
              key={localFile?.url ?? ''}
              ref={localRef}
              src={roomMediaStopped.current ? null : (localFile?.url ?? null)}
              fileName={localFile?.name ?? null}
              variant={snapshot.mode === 'stream' ? 'stream' : 'local'}
              streaming={hostStreaming}
              viewers={hostViewers}
              playbackView={localView}
              playbackActions={playbackActions}
              controlsOpen={windowControls && !pipActive}
              onToggleControls={toggleWindowControls}
              onPick={pickFile}
              onMetadata={onMetadata}
              onProgress={onProgress}
              onUserAction={onLocalUserAction}
              onPlayed={onPlayed}
              onNotice={(text) => notifyRef.current(text)}
            />
          )}

          {!pipActive && !browse && snapshot.mode !== 'site' && found && (
            <button
              type="button"
              className="hw-fullscreen-fab"
              data-hw-region="fullscreen"
              onClick={() => setFullscreen((value) => !value)}
              aria-label={fullscreen ? 'Выйти из полного экрана' : 'На весь экран'}
              title={fullscreen ? 'Свернуть' : 'На весь экран'}
            >
              <Icon name={fullscreen ? 'minimize' : 'maximize'} size={18} />
            </button>
          )}
        </div>

        {/* Комнатный fullscreen — этот контейнер, в том числе над WebView сайта. */}
        {fullscreen && !pipActive && !browse && !site.status.fullscreen &&
          (snapshot.phase === 'joined' || snapshot.phase === 'reconnecting') && (
          <FullscreenChatNotice key={code} roomCode={code} selfUserId={identity.userId} />
        )}

        {showRoomPanels && (
          <ChatPanel
            messages={chat.messages}
            images={chat.images}
            transfers={chat.transfers}
            typingNames={typingNames}
            draft={chat.draft}
            emojiOpen={chat.emojiOpen}
            recents={chat.recents}
            saveHistory={chat.saveHistory}
            notice={chat.notice ?? (!connected ? 'Отправка доступна после подключения' : null)}
            canSend={connected}
            onDraft={onDraft}
            onSend={sendChat}
            onPhoto={onPhoto}
            onRetry={onRetryImage}
            onCancelTransfer={onCancelTransfer}
            onOpenImage={(id) => setViewerImageId(id)}
            onEmoji={onEmoji}
            onReact={sendReaction}
            onToggleEmoji={() => useChatStore.getState().setEmojiOpen(!chat.emojiOpen)}
            onToggleSaveHistory={toggleSaveHistory}
          />
        )}
      </div>

      {!pipActive && !browse && !fullscreen && (
        <FloatingReactions
          reactions={chat.reactions}
          onDone={(key) => useChatStore.getState().dropReaction(key)}
        />
      )}

      {!pipActive &&
        !browse &&
        !fullscreen &&
        !siteStandby &&
        settings.ageGate &&
        site.status.ageGate?.detected &&
        !ageGateHidden && (
        <div className="hw-agegate" data-hw-region="agegate">
          <Icon name="lock" size={18} />
          <div className="hw-agegate-text">
            <strong>Сайт просит подтвердить возраст</strong>
            <p>
              HeliWatch не обходит возрастные ограничения. Войдите в аккаунт в окне
              сайта или откройте это видео в браузере.
            </p>
          </div>
          <button
            type="button"
            className="hw-iconbtn hw-iconbtn--small"
            onClick={() => setAgeGateHidden(true)}
            aria-label="Скрыть подсказку"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
      )}

      {showRoomPanels && (
        <ChatDock
          voice={{
            supported: isVoiceSupported() && (!relayRoom || isRelayVoiceSupported()),
            unavailableReason: relayRoom && !isRelayVoiceSupported()
              ? 'Голос через реле недоступен в этой версии Android WebView'
              : undefined,
            active: voiceActive,
            muted: voiceMuted,
            level: voiceLevel,
            speaking: speakingNames,
            busy: voiceBusy,
            canStart: connected,
          }}
          onToggleMic={toggleMic}
        />
      )}

      {pipActive && (
        <PipLayer
          message={pipMessageLine(lastMessage)}
          micOn={voiceActive && !voiceMuted}
          startedAt={sessionStartedAt.current}
        />
      )}

      {!pipActive && browse && (
        <BrowseOverlay
          canConfirm={candidateHref !== null}
          onBack={() => exitBrowse()}
          onYoutube={openYoutubeBrowse}
          onConfirm={() => confirmBrowse('watch')}
          onAddToQueue={selfHost ? () => confirmBrowse('queue') : undefined}
        />
      )}

      {!pipActive && !browse && snapshot.mode === 'site' && (
        <RoomQueue
          open={queueOpen}
          items={queue}
          activeIndex={siteQueueIndex(queue, selfHost
            ? (queueLaunch.current ? lastPublishedUrl.current : site.status.url)
            : (lastLoadedUrl.current || clientRef.current?.playback.src.url || ''), snapshot.playback?.src.player ?? null)}
          canEdit={selfHost}
          canAddCurrent={siteVideo.found && !site.status.loading && !queueLaunch.current}
          onClose={() => setQueueOpen(false)}
          onPlay={playQueueIndex}
          onRemove={removeQueueIndex}
          onAddCurrent={addCurrentToQueue}
          onClear={clearQueue}
        />
      )}

      {!pipActive && viewerImageId && viewerUrl && (
        <ImageViewer url={viewerUrl} onClose={() => setViewerImageId(null)} />
      )}

      {!pipActive && (
        <ModerationPanel
          open={moderationOpen}
          members={snapshot.members}
          selfUserId={identity.userId}
          hostUserId={snapshot.hostUserId}
          driverId={snapshot.driverId}
          canModerate={selfHost}
          title={roomTitleOrCode(snapshot.title, code)}
          limit={snapshot.limit}
          closed={snapshot.closed}
          relayRoom={relayRoom}
          knock={snapshot.knock}
          mode={snapshot.mode}
          phase={snapshot.phase}
          strategy={snapshot.strategy}
          peerCount={snapshot.peerCount}
          hint={snapshot.hint}
          error={snapshot.error}
          diagnostics={DEV_TOOLS || snapshot.mode === 'site' ? {
            seq: snapshot.playback?.seq ?? 0,
            drift: snapshot.drift,
            onCopySite: snapshot.mode === 'site' ? () => { void copyPlayerDiagnostics(); } : undefined,
            onShowZones: DEV_TOOLS ? () => {
              setModerationOpen(false);
              if (!zonesOpen) onToggleZones();
            } : undefined,
          } : undefined}
          pendingCount={snapshot.joinRequests.length}
          onClose={() => setModerationOpen(false)}
          onKick={moderateKick}
          onBan={moderateBan}
          onMute={moderateMute}
          onTransfer={moderateTransfer}
          onMeta={updateMeta}
          onCloseRoom={closeRoom}
        />
      )}

      <RemoteAudio streams={remoteStreams} volume={settings.voiceVolume} />

      {(unavailable || snapshot.phase === 'closed' || snapshot.phase === 'error') && (
        <div className="hw-roommsg" data-hw-region="roommsg">
          <div className="hw-roommsg-card" role="dialog" aria-modal="true" aria-labelledby="hw-roommsg-title" aria-describedby="hw-roommsg-note">
            <Icon name={snapshot.phase === 'closed' ? 'users' : 'close'} size={28} />
            <h2 id="hw-roommsg-title">{snapshot.phase === 'closed' ? 'Комната закрыта' : 'Комната недоступна'}</h2>
            <p id="hw-roommsg-note">{(unavailable ? snapshot.hint ?? snapshot.error : snapshot.error ?? snapshot.hint) ?? 'Соединение завершено.'}</p>
            {unavailable && (
              <button type="button" className="hw-primary" onClick={() => void clientRef.current?.retryConnection()}>
                Повторить подключение
              </button>
            )}
            <button type="button" className={unavailable ? 'hw-ghost' : 'hw-primary'} onClick={leave}>
              На главную
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
