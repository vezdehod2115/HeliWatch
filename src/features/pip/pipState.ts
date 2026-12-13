/*
 * Чистая логика PiP-слоя и фонового снимка комнаты.
 *
 * Здесь нет ни нативных вызовов, ни React: только преобразования, которые
 * проверяются тестами (`pipState.test.ts`). Нативную часть вызывают
 * `native/pip.ts` и `native/service.ts`.
 */

import type { RoomMode } from '../../net/protocol';

/** Лимиты Android PiP: система отклоняет окна вне этого диапазона. */
export const PIP_MIN_ASPECT = 0.42;
export const PIP_MAX_ASPECT = 2.39;
export const DEFAULT_ASPECT = 16 / 9;

export type PipActionId = 'toggle' | 'mic' | 'expand' | 'leave';
export type PipActionIcon = 'play' | 'pause' | 'mic' | 'mic-off' | 'expand' | 'close';

export interface PipAction {
  id: PipActionId;
  label: string;
  icon: PipActionIcon;
  active: boolean;
}

export interface PipControls {
  playing: boolean;
  micOn: boolean;
  micAvailable: boolean;
}

export interface PipCapability {
  roomActive: boolean;
  pipSupported: boolean;
  inPip: boolean;
}

/** Пропорции текущего видео: мусор и нули дают 16:9, значения — в лимитах PiP. */
export function pipAspect(width: number | undefined, height: number | undefined): number {
  if (
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return DEFAULT_ASPECT;
  }
  const aspect = width / height;
  return Math.min(PIP_MAX_ASPECT, Math.max(PIP_MIN_ASPECT, aspect));
}

/** Действия окна PiP: пауза/плей, микрофон и «развернуть». */
export function pipActions(state: PipControls): PipAction[] {
  const actions: PipAction[] = [
    {
      id: 'toggle',
      label: state.playing ? 'Пауза' : 'Играть',
      icon: state.playing ? 'pause' : 'play',
      active: state.playing,
    },
  ];
  if (state.micAvailable) {
    actions.push({
      id: 'mic',
      label: state.micOn ? 'Выключить микрофон' : 'Включить микрофон',
      icon: state.micOn ? 'mic' : 'mic-off',
      active: state.micOn,
    });
  }
  actions.push({ id: 'expand', label: 'Развернуть', icon: 'expand', active: false });
  return actions;
}

/** Кнопки уведомления: те же действия плюс выход из комнаты. */
export function notificationActions(state: PipControls): PipAction[] {
  return [
    ...pipActions(state).filter((action) => action.id !== 'expand'),
    { id: 'leave', label: 'Выйти из комнаты', icon: 'close', active: false },
  ];
}

/** Можно ли входить в PiP: сначала должна быть комната. */
export function shouldEnterPip(state: PipCapability): { ok: boolean; reason?: string } {
  if (!state.roomActive) {
    return { ok: false, reason: 'Сначала войдите в комнату' };
  }
  if (!state.pipSupported) {
    return { ok: false, reason: 'Устройство не поддерживает PiP' };
  }
  return { ok: true };
}

/** Одна строка для PiP-окна: текст, «Фото» или подпись пустого чата. */
export function pipMessageLine(
  message: { kind?: string; text?: string } | null | undefined,
  empty = 'Чат комнаты',
): string {
  if (!message) {
    return empty;
  }
  const raw = (message.text ?? '').replace(/\s+/g, ' ').trim();
  if (raw) {
    return raw.length > 120 ? `${raw.slice(0, 119)}…` : raw;
  }
  if (message.kind === 'image') {
    return 'Фото в чате';
  }
  return empty;
}

/** Время в комнате для PiP-полосы: m:ss, после часа — h:mm:ss. */
export function formatPipUptime(ms: number): string {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${ss}`;
  }
  return `${minutes}:${ss}`;
}

export interface SessionPayloadInput {
  code: string;
  title?: string;
  /** Identifies this media instance so Android never reuses the previous clip artwork. */
  mediaKey?: string;
  mode: RoomMode;
  roomActive: boolean;
  playing: boolean;
  micOn: boolean;
  message?: string;
  videoWidth?: number;
  videoHeight?: number;
  /** Позиция и длительность в секундах; в нативный слой уходят миллисекунды. */
  position?: number;
  duration?: number;
  playbackRate?: number;
  hasMedia: boolean;
  canControl?: boolean;
  canSeek?: boolean;
  voiceActive?: boolean;
  /** Автовход в PiP из настроек. По умолчанию включён. */
  pipEnabled?: boolean;
}

/** Снимок для Kotlin: сервис, уведомление и параметры PiP. */
export interface SessionPayload {
  code: string;
  title: string;
  mediaKey: string;
  mode: RoomMode;
  roomActive: boolean;
  playing: boolean;
  micOn: boolean;
  message: string;
  videoWidth: number;
  videoHeight: number;
  positionMs: number;
  durationMs: number;
  playbackRate: number;
  hasMedia: boolean;
  canControl: boolean;
  canSeek: boolean;
  voiceActive: boolean;
  pipEnabled: boolean;
}

export function sessionTimeMs(seconds: number | undefined): number {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return 0;
  }
  return Math.min(24 * 60 * 60 * 1000, Math.round(seconds * 1000));
}

export function sessionPayload(input: SessionPayloadInput): SessionPayload {
  const { hasMedia } = input;
  const durationMs = hasMedia ? sessionTimeMs(input.duration) : 0;
  const positionMs = hasMedia ? sessionTimeMs(input.position) : 0;
  const rate = input.playbackRate ?? 1;
  const canControl = hasMedia && input.canControl !== false;
  const dimension = (value = 0): number => Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  return {
    code: input.code,
    title: (input.title ?? '').slice(0, 80),
    mediaKey: hasMedia ? (input.mediaKey ?? '').slice(0, 4096) : '',
    mode: input.mode,
    roomActive: input.roomActive,
    playing: hasMedia && input.playing,
    micOn: input.micOn,
    message: (input.message ?? '').replace(/\s+/g, ' ').slice(0, 140),
    videoWidth: hasMedia ? dimension(input.videoWidth) : 0,
    videoHeight: hasMedia ? dimension(input.videoHeight) : 0,
    positionMs: durationMs > 0 ? Math.min(positionMs, durationMs) : positionMs,
    durationMs,
    playbackRate: Number.isFinite(rate) && rate > 0 ? Math.min(4, rate) : 1,
    hasMedia,
    canControl,
    canSeek: canControl && durationMs > 0 && input.canSeek !== false,
    voiceActive: input.voiceActive ?? input.micOn,
    pipEnabled: input.pipEnabled !== false,
  };
}

/**
 * Одинаковый снимок не нужно отправлять в Kotlin повторно.
 *
 * Позиция меняется каждую секунду; при воспроизведении округляем её до 2 секунд —
 * системный плеер сам экстраполирует время, а при паузе/перемотке позиция важна
 * точно, поэтому пауза сравнивает миллисекунды как есть.
 */
export function sessionPositionKey(payload: Pick<SessionPayload, 'playing' | 'positionMs'>): number {
  return payload.playing
    ? Math.floor(payload.positionMs / 2000)
    : payload.positionMs;
}

export function sessionSignature(payload: SessionPayload): string {
  return [
    payload.code,
    payload.title,
    payload.mediaKey,
    payload.mode,
    payload.roomActive ? '1' : '0',
    payload.playing ? '1' : '0',
    payload.micOn ? '1' : '0',
    payload.message,
    payload.videoWidth,
    payload.videoHeight,
    sessionPositionKey(payload),
    payload.durationMs,
    payload.playbackRate,
    payload.hasMedia,
    payload.canControl,
    payload.canSeek,
    payload.voiceActive,
    payload.pipEnabled,
  ].map((value) => JSON.stringify(value)).join('|');
}
