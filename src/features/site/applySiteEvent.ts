import { normalizeRoomCode, parseFriendInput } from '../../net/protocol';
import { EMPTY_STATUS, type SiteEvent, type SiteStatus, type VideoInfo } from './types';

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const num = (value: unknown, fallback: number): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback;

const str = (value: unknown, fallback = ''): string =>
  typeof value === 'string' ? value : fallback;

const bool = (value: unknown, fallback = false): boolean =>
  typeof value === 'boolean' ? value : fallback;

export function sameVideoMetadata(a: VideoInfo, b: VideoInfo): boolean {
  return a.found === b.found && a.count === b.count && a.playing === b.playing &&
    a.duration === b.duration && a.rate === b.rate && a.muted === b.muted &&
    a.width === b.width && a.height === b.height && a.src === b.src && a.startable === b.startable;
}

function withVideo(state: SiteStatus, video: VideoInfo): SiteStatus {
  return video.time === state.video.time && sameVideoMetadata(state.video, video)
    ? state : { ...state, video };
}

const clampTime = (time: number, duration: number): number => {
  if (time < 0) {
    return 0;
  }
  return duration > 0 ? Math.min(time, duration) : time;
};

function applyPageEvent(
  state: SiteStatus,
  event: string,
  raw: unknown,
): SiteStatus {
  const data = isObject(raw) ? raw : {};
  switch (event) {
    case 'hook-ready': {
      const count = num(data.videoCount, state.video.count);
      return {
        ...state,
        hookReady: true,
        url: str(data.href, state.url),
        title: str(data.title, state.title),
        video: {
          ...state.video,
          count,
          found: state.video.found && count > 0,
        },
      };
    }
    case 'video': {
      const count = num(data.count, state.video.count);
      const duration = num(data.duration, state.video.duration);
      const video: VideoInfo = {
        found: bool(data.found, count > 0),
        count,
        playing: bool(data.playing, state.video.playing),
        time: clampTime(num(data.time, state.video.time), duration),
        duration,
        rate: num(data.rate, state.video.rate),
        muted: bool(data.muted, state.video.muted),
        width: num(data.width, state.video.width),
        height: num(data.height, state.video.height),
        src: str(data.src, state.video.src),
        startable: bool(data.startable),
      };
      return withVideo(state, video);
    }
    case 'note':
      return {
        ...state,
        notice: {
          text: str(data.message, 'Сайт сообщил о проблеме'),
          at: Date.now(),
        },
      };
    case 'age-gate': {
      // Best effort: только подсказка «сайт просит подтвердить возраст».
      if (!bool(data.detected, false)) {
        return { ...state, ageGate: null };
      }
      return {
        ...state,
        ageGate: {
          detected: true,
          host: str(data.host),
          hint: str(data.hint),
          at: Date.now(),
        },
      };
    }
    default: {
      // page-hook присылает remote-play/pause/seek/setRate после применения
      // команды из комнаты: это тоже снимок видео, обновляем состояние.
      if (event.startsWith('remote-') && 'time' in data) {
        const count = num(data.count, state.video.count);
        const duration = num(data.duration, state.video.duration);
        return withVideo(state, {
          found: count > 0,
          count,
          playing: bool(data.playing, state.video.playing),
          time: clampTime(num(data.time, state.video.time), duration),
          duration,
          rate: num(data.rate, state.video.rate),
          muted: bool(data.muted, state.video.muted),
          width: num(data.width, state.video.width),
          height: num(data.height, state.video.height),
          src: str(data.src, state.video.src),
        });
      }
      return state;
    }
  }
}

/** Чистое преобразование event → state: так проще тестировать на этапе 2. */
export function applySiteEvent(state: SiteStatus, event: SiteEvent): SiteStatus {
  // Навигация и медиасобытия поискового WebView не меняют снимок плеера комнаты.
  if (event.browseId !== undefined) return state;
  switch (event.t) {
    case 'nav': {
      const loading = bool(event.loading, state.loading);
      return {
        ...state,
        url: str(event.url, state.url),
        video: loading ? EMPTY_STATUS.video : state.video,
        title: str(event.title, state.title),
        canGoBack: bool(event.canGoBack, state.canGoBack),
        canGoForward: bool(event.canGoForward, state.canGoForward),
        loading,
        loadError: loading ? null : state.loadError,
      };
    }
    case 'hook': {
      const count = num(event.videoCount, state.video.count);
      return {
        ...state,
        hookReady: bool(event.ready, state.hookReady),
        video: { ...state.video, count },
      };
    }
    case 'tap':
      return {
        ...state,
        lastTap: {
          target:
            event.target === 'react' || event.target === 'site' || event.target === 'blocked'
              ? event.target
              : 'site',
          x: num(event.x, 0),
          y: num(event.y, 0),
          at: Date.now(),
        },
      };
    case 'fullscreen':
      return { ...state, fullscreen: bool(event.on, false) };
    case 'deeplink': {
      const userId = typeof event.friend === 'string' ? parseFriendInput(event.friend) : null;
      if (userId) {
        return { ...state, friendLink: { userId, at: Date.now() } };
      }
      const code = normalizeRoomCode(str(event.code));
      return code ? { ...state, deepLink: { code, at: Date.now() } } : state;
    }
    case 'back-root':
      return {
        ...state,
        backRootAt: state.backRootAt + 1,
      };
    case 'back-overlay':
      // Панель React (чат/эмодзи/фото) сама решает, что закрыть.
      return {
        ...state,
        backOverlayAt: state.backOverlayAt + 1,
      };
    case 'error':
      return {
        ...state,
        ...(event.pageLoad === true ? {
          loading: false,
          hookReady: false,
          video: EMPTY_STATUS.video,
          loadError: {
            message: str(event.message, 'Страница не загрузилась'),
            url: str(event.url, state.url),
            code: typeof event.errorCode === 'number' ? event.errorCode : undefined,
          },
        } : {}),
        notice: {
          text: str(event.message, 'Ошибка нативного слоя'),
          at: Date.now(),
        },
      };
    case 'page':
      return applyPageEvent(state, str(event.event), event.data);
    default:
      return state;
  }
}
