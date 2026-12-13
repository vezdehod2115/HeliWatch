/*
 * Захват видео с телефона хоста для стрима файла (режим B, этап 5).
 *
 * Основной путь — `HTMLVideoElement.captureStream()`: Chromium отдаёт кадры
 * декодера как есть, без перерисовки. Если его нет или видео не даёт
 * видеотрек, включается фоллбэк canvas + WebAudio: при воспроизведении canvas
 * рисует до 30 кадров/с, на паузе обновляет кадр для новых зрителей раз в секунду.
 * Звук идёт через `AudioContext.createMediaElementSource`.
 *
 * Файл выбирается штатным пикером и играет из blob-URL, поэтому canvas не
 * tainted и `drawImage` не бросает SecurityError. Для сторонних сайтов этот
 * модуль не используется: там режим A и второй WebView.
 */

import {
  STREAM_CAPTURE_FPS,
  STREAM_CAPTURE_MAX_SIDE,
  type StreamCaptureKind,
} from '../net/protocol';

/** Размер кадра фоллбэка: не увеличиваем видео и не выходим за 1280 px. */
export function fitStreamSize(
  width: number,
  height: number,
  maxSide: number = STREAM_CAPTURE_MAX_SIDE,
): { width: number; height: number } {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0 ||
    !Number.isFinite(maxSide) ||
    maxSide <= 0
  ) {
    return { width: 0, height: 0 };
  }
  const scale = Math.min(1, maxSide / Math.max(width, height));
  return {
    width: Math.max(2, Math.round(width * scale)),
    height: Math.max(2, Math.round(height * scale)),
  };
}

/** `.mkv` играет не на всех прошивках — предупреждаем до выбора файла. */
export function isMkvName(name: string): boolean {
  return /\.mkv$/i.test(name.trim());
}

/** Чем захватываем кадр: прямым API или canvas-фоллбэком. */
export function preferredCaptureMethod(video: {
  captureStream?: unknown;
  mozCaptureStream?: unknown;
}): 'captureStream' | 'canvas' {
  return typeof video.captureStream === 'function' || typeof video.mozCaptureStream === 'function'
    ? 'captureStream'
    : 'canvas';
}

/** Понятная причина, почему раздача не началась. */
export function describeCaptureError(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }
  return 'Не удалось захватить видео: проверьте, что файл воспроизводится';
}

export interface VideoCapture {
  stream: MediaStream;
  kind: StreamCaptureKind;
  width: number;
  height: number;
  /**
   * `AudioContext` создаётся до первого жеста и стартует в suspended.
   * Хост вызывает это из обработчика play — без жеста звук не пойдёт.
   */
  resume: () => Promise<void>;
  dispose: () => void;
}

interface AudioCapture {
  context: AudioContext;
  source: MediaElementAudioSourceNode;
  destination: MediaStreamAudioDestinationNode;
  track: MediaStreamTrack | null;
}

function releaseAudioCapture(audio: AudioCapture | null): void {
  if (!audio) return;
  // Отсоединять нужно исходящее ребро source → destination, а не сам выход.
  audio.source.disconnect(audio.destination);
  audio.track?.stop();
}

interface AudioGraph {
  context: AudioContext;
  source: MediaElementAudioSourceNode;
}

/**
 * `createMediaElementSource` можно вызвать для элемента только один раз.
 * Граф (контекст+источник) кешируем на элемент, а destination создаём заново
 * на каждый захват: так смена файла не ломает звук и не копит контексты.
 */
const audioGraphs = new WeakMap<HTMLVideoElement, AudioGraph>();

/** Вызывается при удалении элемента, не при временной остановке раздачи. */
export function releaseVideoAudio(video: HTMLVideoElement): void {
  const graph = audioGraphs.get(video);
  if (!graph) return;
  audioGraphs.delete(video);
  graph.source.disconnect();
  void graph.context.close().catch(() => undefined);
}

type CaptureElement = HTMLVideoElement & {
  captureStream?: () => MediaStream;
  mozCaptureStream?: () => MediaStream;
};

const CANVAS_FRAME_MS = Math.round(1000 / STREAM_CAPTURE_FPS);
const CANVAS_REFRESH_MS = 1000;

function createAudioCapture(video: HTMLVideoElement): AudioCapture | null {
  const scope = globalThis as unknown as {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  const Ctor = scope.AudioContext ?? scope.webkitAudioContext;
  if (!Ctor) {
    return null;
  }
  try {
    let graph = audioGraphs.get(video);
    if (!graph) {
      const context = new Ctor();
      const source = context.createMediaElementSource(video);
      // Слышим файл локально; микрофонный стрим идёт отдельным destination.
      source.connect(context.destination);
      graph = { context, source };
      audioGraphs.set(video, graph);
    }
    const destination = graph.context.createMediaStreamDestination();
    graph.source.connect(destination);
    return {
      context: graph.context,
      source: graph.source,
      destination,
      track: destination.stream.getAudioTracks()[0] ?? null,
    };
  } catch {
    // Элемент уже был подключён к другому AudioContext или нет звука.
    return null;
  }
}

function tryDirectVideo(video: CaptureElement): MediaStream | null {
  const method = video.captureStream ?? video.mozCaptureStream;
  if (typeof method !== 'function') {
    return null;
  }
  try {
    const stream = method.call(video);
    if (stream.getVideoTracks().length === 0) {
      for (const track of stream.getTracks()) track.stop();
      return null;
    }
    return stream;
  } catch {
    return null;
  }
}

function startCanvasVideo(
  video: HTMLVideoElement,
  width: number,
  height: number,
): { stream: MediaStream; stop: () => void } | null {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) {
    return null;
  }
  let stream: MediaStream | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let lastTime: number | undefined;
  let lastDrawAt = 0;
  const events = ['playing', 'pause', 'ended', 'seeking', 'seeked', 'loadeddata', 'emptied'];
  const draw = (force = false): void => {
    if (video.readyState < 2 || video.seeking) return;
    const now = Date.now();
    const time = video.currentTime;
    if (!force && time === lastTime && now - lastDrawAt < CANVAS_REFRESH_MS) return;
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    lastTime = time;
    lastDrawAt = now;
  };
  const updateTimer = (): void => {
    if (timer !== undefined) globalThis.clearInterval(timer);
    // rAF и video frame callbacks могут остановиться при скрытии WebView.
    const interval = video.paused || video.ended || video.seeking ? CANVAS_REFRESH_MS : CANVAS_FRAME_MS;
    timer = globalThis.setInterval(() => draw(interval === CANVAS_REFRESH_MS), interval);
  };
  const onVideoEvent = (event: Event): void => {
    if (event.type === 'emptied') lastTime = undefined;
    draw(event.type === 'loadeddata' || event.type === 'seeked');
    updateTimer();
  };
  const stop = (): void => {
    if (timer !== undefined) globalThis.clearInterval(timer);
    for (const event of events) video.removeEventListener(event, onVideoEvent);
    for (const track of stream?.getTracks() ?? []) track.stop();
  };
  try {
    // Canvas отдаёт кадр при рисовании. API доступен и без requestFrame.
    stream = canvas.captureStream();
    if (stream.getVideoTracks().length === 0) {
      stop();
      return null;
    }
    draw(true);
    for (const event of events) video.addEventListener(event, onVideoEvent);
    updateTimer();
    return { stream, stop };
  } catch {
    stop();
    return null;
  }
}

/**
 * Захватить воспроизводимый `<video>` в MediaStream для WebRTC.
 *
 * Видео берём из `captureStream` (если получилось) иначе из canvas. Звук —
 * из `captureStream` (если там есть аудиотрек) иначе из WebAudio: так хост
 * слышит файл сам и не получает рассинхрон между двумя источниками.
 */
export async function captureVideo(video: HTMLVideoElement): Promise<VideoCapture> {
  if (!video) {
    throw new Error('Плеер не готов: сначала выберите видео');
  }
  const element = video as CaptureElement;
  const size = fitStreamSize(video.videoWidth, video.videoHeight);

  const direct = tryDirectVideo(element);
  // Если прямой захват уже отдал звук и элемента ещё нет в WebAudio-графе,
  // WebAudio не подключаем: иначе он перехватил бы локальное воспроизведение.
  const directAudio = direct?.getAudioTracks()[0] ?? null;
  const audio =
    !directAudio || audioGraphs.has(video) ? createAudioCapture(video) : null;
  let canvas: { stream: MediaStream; stop: () => void } | null = null;
  let kind: StreamCaptureKind = 'direct';

  let videoTrack = direct?.getVideoTracks()[0] ?? null;
  if (!videoTrack) {
    // Без размеров кадра canvas не нарисует: ждём metadata у элемента.
    if (size.width < 2 || size.height < 2) {
      releaseAudioCapture(audio);
      throw new Error('Видео ещё не загрузило кадр: подождите секунду и нажмите play');
    }
    canvas = startCanvasVideo(video, size.width, size.height);
    videoTrack = canvas?.stream.getVideoTracks()[0] ?? null;
    kind = 'canvas';
  }

  if (!videoTrack) {
    canvas?.stop();
    releaseAudioCapture(audio);
    throw new Error('Этот файл не отдаёт видео: кодек не поддерживается WebView');
  }

  const audioTrack = audio?.track ?? directAudio ?? null;
  const tracks: MediaStreamTrack[] = [videoTrack];
  if (audioTrack) {
    tracks.push(audioTrack);
  }
  const stream = new MediaStream(tracks);
  let disposed = false;

  return {
    stream,
    kind,
    width: size.width || video.videoWidth,
    height: size.height || video.videoHeight,
    resume: async () => {
      if (!audio || disposed) {
        return;
      }
      if (audio.context.state === 'suspended') {
        await audio.context.resume().catch(() => undefined);
      }
    },
    dispose: () => {
      if (disposed) {
        return;
      }
      disposed = true;
      canvas?.stop();
      for (const track of stream.getTracks()) {
        track.stop();
      }
      // Треки direct тоже принадлежат нам: останавливаем их отдельно,
      // потому что в stream попали копии ссылок.
      for (const track of direct?.getTracks() ?? []) {
        track.stop();
      }
      if (audio) {
        try {
          // Сам граф воспроизведения остаётся; удаляется выход в старый поток.
          releaseAudioCapture(audio);
        } catch {
          // Узел уже отключён.
        }
      }
    },
  };
}
