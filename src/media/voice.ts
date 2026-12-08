/*
 * Голос комнаты (§4.6).
 *
 * Микрофон берётся один раз с эхо- и шумоподавлением; вкл/выкл идёт через
 * `sender.replaceTrack` (net/trystero.ts) и не запускает renegotiation.
 * Индикатор речи и уровень считаются по AnalyserNode: чистые расчёты вынесены
 * в SpeakingDetector, чтобы их можно было проверить в Node без WebAudio.
 */

export const VOICE_CONSTRAINTS: MediaStreamConstraints = {
  audio: {
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: 1,
  },
  video: false,
};

/** Порог «говорит»: −42 dBFS, отпускание — ниже −48 dBFS. */
export const SPEAKING_ON_DB = -42;
export const SPEAKING_OFF_DB = -48;
export const SPEAKING_HOLD_MS = 600;
/** Как часто обновляем уровень в интерфейсе. */
export const LEVEL_INTERVAL_MS = 120;

export function rmsFromSamples(samples: Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const value = samples[index] ?? 0;
    sum += value * value;
  }
  return Math.sqrt(sum / samples.length);
}

/** RMS → dBFS. Ноль и почти-ноль дают −80 dB, чтобы не уходить в −∞. */
export function rmsToDb(rms: number): number {
  const safe = Math.max(rms, 1e-4);
  return Math.max(-80, Math.min(0, 20 * Math.log10(safe)));
}

/** Уровень 0…1 для полоски микрофона. */
export function levelFromDb(db: number): number {
  return Math.max(0, Math.min(1, (db + 60) / 60));
}

export interface SpeakingDecision {
  speaking: boolean;
  level: number;
  db: number;
}

/**
 * Гистерезис индикатора речи: включается на −42 dBFS, выключается на −48 dBFS
 * после 600 мс тишины. Так мигание не дёргает интерфейс и ducking.
 */
export class SpeakingDetector {
  private speakingValue = false;
  private quietSince: number | null = null;
  private readonly onDb: number;
  private readonly offDb: number;
  private readonly holdMs: number;

  constructor(options: { onDb?: number; offDb?: number; holdMs?: number } = {}) {
    this.onDb = options.onDb ?? SPEAKING_ON_DB;
    this.offDb = options.offDb ?? SPEAKING_OFF_DB;
    this.holdMs = options.holdMs ?? SPEAKING_HOLD_MS;
  }

  get speaking(): boolean {
    return this.speakingValue;
  }

  feed(rms: number, now: number): SpeakingDecision {
    const db = rmsToDb(rms);
    const level = levelFromDb(db);
    if (db >= this.onDb) this.speakingValue = true;
    if (this.speakingValue && db <= this.offDb) {
      this.quietSince ??= now;
      if (now - this.quietSince >= this.holdMs) this.reset();
    } else {
      this.quietSince = null;
    }
    return { speaking: this.speakingValue, level, db };
  }

  reset(): void {
    this.speakingValue = false;
    this.quietSince = null;
  }
}

export interface VoiceEngineCallbacks {
  onLocal?: (decision: SpeakingDecision) => void;
  /** Захват закончился сам (например, отзыв разрешения), не через stop(). */
  onLocalEnded?: (stream: MediaStream) => void;
  onRemote?: (peerId: string, decision: SpeakingDecision) => void;
  onRemoteStream?: (peerId: string, stream: MediaStream) => void;
}

interface VoiceAnalysis {
  reset: () => void;
  close: () => void;
}

interface LocalVoice {
  stream: MediaStream;
  track: MediaStreamTrack;
  analysis: VoiceAnalysis | null;
  onEnded: () => void;
}

interface RemoteVoice {
  stream: MediaStream;
  track: MediaStreamTrack | undefined;
  analysis: VoiceAnalysis | null;
}

function silence(): SpeakingDecision {
  return { speaking: false, level: 0, db: -80 };
}

/** Захват микрофона и независимый от воспроизведения анализ голоса. */
export class VoiceEngine {
  private readonly callbacks: VoiceEngineCallbacks;
  private local: LocalVoice | null = null;
  private starting: Promise<MediaStream> | null = null;
  private localMuted = false;
  private readonly remotes = new Map<string, RemoteVoice>();
  private stopped = false;

  constructor(callbacks: VoiceEngineCallbacks = {}) {
    this.callbacks = callbacks;
  }

  get stream(): MediaStream | null {
    return this.local?.stream ?? null;
  }

  get active(): boolean {
    return this.local !== null;
  }

  /** Параллельные запросы используют один getUserMedia и один результат. */
  start(): Promise<MediaStream> {
    if (this.stopped) return Promise.reject(new DOMException('Комната закрыта', 'AbortError'));
    if (this.local) return Promise.resolve(this.local.stream);
    this.starting ??= this.acquireLocalStream().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /** Запоминает mute, даже пока пользователь отвечает на системный запрос. */
  setMuted(muted: boolean): void {
    if (this.stopped) return;
    this.localMuted = muted;
    if (muted) {
      // `enabled = false` mutes samples but leaves Android's microphone capture
      // active. Release the stream so the system recording indicator can stop.
      this.releaseLocal();
      return;
    }
    for (const track of this.local?.stream.getAudioTracks() ?? []) track.enabled = true;
  }

  /** Новый stream того же пира заменяет анализ; повторные события — no-op. */
  attachRemote(peerId: string, stream: MediaStream): void {
    if (this.stopped) return;
    const track = stream.getAudioTracks()[0];
    const previous = this.remotes.get(peerId);
    if (previous?.stream === stream && previous.track === track) return;
    this.detachRemote(peerId);
    if (this.stopped) return;

    const analysis = track ? analyseVoice(stream, track, (decision) => {
      this.callbacks.onRemote?.(peerId, decision);
    }) : null;
    this.remotes.set(peerId, { stream, track, analysis });
    this.callbacks.onRemoteStream?.(peerId, stream);
  }

  detachRemote(peerId: string): void {
    const remote = this.remotes.get(peerId);
    if (!remote) return;
    this.remotes.delete(peerId);
    remote.analysis?.close();
    this.callbacks.onRemote?.(peerId, silence());
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.releaseLocal();
    for (const peerId of this.remotes.keys()) this.detachRemote(peerId);
  }

  private async acquireLocalStream(): Promise<MediaStream> {
    if (!isVoiceSupported()) {
      throw new Error('Микрофон доступен только в приложении HeliWatch');
    }
    const stream = await navigator.mediaDevices.getUserMedia(VOICE_CONSTRAINTS);
    if (this.stopped) {
      // Android может выдать разрешение уже после ухода из комнаты.
      stopTracks(stream);
      throw new DOMException('Комната закрыта', 'AbortError');
    }
    const audio = stream.getAudioTracks();
    const track = audio[0];
    if (!track || track.readyState !== 'live') {
      stopTracks(stream);
      throw new DOMException('Захват не вернул активный звуковой трек', 'AbortError');
    }
    for (const item of audio) item.enabled = !this.localMuted;
    const onEnded = () => {
      if (this.local?.stream !== stream) return;
      this.releaseLocal();
      this.callbacks.onLocalEnded?.(stream);
    };
    const analysis = analyseVoice(stream, track, (decision) => this.callbacks.onLocal?.(decision));
    this.local = { stream, track, analysis, onEnded };
    track.addEventListener('ended', onEnded, { once: true });
    return stream;
  }

  private releaseLocal(): void {
    const local = this.local;
    if (!local) return;
    this.local = null;
    local.track.removeEventListener('ended', local.onEnded);
    local.analysis?.close();
    stopTracks(local.stream);
    this.callbacks.onLocal?.(silence());
  }
}

function stopTracks(stream: MediaStream): void {
  for (const track of stream.getTracks()) track.stop();
}

/** Анализ не воспроизводит звук: это отдельная задача элемента <audio>. */
function analyseVoice(
  stream: MediaStream,
  track: MediaStreamTrack,
  onDecision: (decision: SpeakingDecision) => void,
): VoiceAnalysis | null {
  const AudioContextCtor = getAudioContextCtor();
  if (!AudioContextCtor) return null;
  let ctx: AudioContext | undefined;
  let source: MediaStreamAudioSourceNode | undefined;
  const release = () => {
    try {
      source?.disconnect();
    } catch {
      // Даже если источник уже отключён, освобождаем сам контекст.
    }
    if (ctx && ctx.state !== 'closed') void ctx.close().catch(() => undefined);
  };
  try {
    const context = ctx = new AudioContextCtor();
    source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const detector = new SpeakingDetector();
    const buffer = new Float32Array(analyser.fftSize);
    let sampling = false;
    const reset = () => {
      detector.reset();
      sampling = false;
    };
    void context.resume().catch(() => undefined);
    const timer = setInterval(() => {
      // Подвешенный контекст может возвращать предыдущий, уже неактуальный кадр.
      if (context.state !== 'running' || track.readyState !== 'live' || !track.enabled || track.muted) {
        if (sampling) {
          reset();
          onDecision(silence());
        }
        return;
      }
      sampling = true;
      analyser.getFloatTimeDomainData(buffer);
      onDecision(detector.feed(rmsFromSamples(buffer), performance.now()));
    }, LEVEL_INTERVAL_MS);
    return { reset, close: () => { clearInterval(timer); release(); } };
  } catch (error) {
    release();
    console.warn('[heliwatch] не удалось включить анализ голоса', error);
    return null;
  }
}

type AudioContextCtor = typeof AudioContext;

function getAudioContextCtor(): AudioContextCtor | null {
  const scope = globalThis as unknown as {
    AudioContext?: AudioContextCtor;
    webkitAudioContext?: AudioContextCtor;
  };
  return scope.AudioContext ?? scope.webkitAudioContext ?? null;
}

export function isVoiceSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.mediaDevices?.getUserMedia === 'function'
  );
}

/** Понятный текст для ошибок getUserMedia (§ чеклист этапа 3). */
export function describeVoiceError(error: unknown): string {
  const name = typeof error === 'object' && error !== null && 'name' in error
    ? String((error as { name?: unknown }).name)
    : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'SecurityError':
      return 'Микрофон запрещён: разрешите запись звука в настройках Android для HeliWatch';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'На телефоне не найден микрофон';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Микрофон занят другим приложением — закройте его и попробуйте снова';
    case 'OverconstrainedError':
    case 'ConstraintNotSatisfiedError':
      return 'Микрофон не поддерживает нужные параметры записи';
    case 'AbortError':
      return 'Запись с микрофона прервалась — попробуйте ещё раз';
    default:
      break;
  }
  if (error instanceof Error && error.message) {
    return `Не удалось включить микрофон: ${error.message}`;
  }
  return 'Не удалось включить микрофон';
}
