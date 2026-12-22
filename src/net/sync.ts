/*
 * Автокоррекция расхождения воспроизведения (§4.5.3) и лимиты команд.
 *
 * Чистые функции без таймеров и DOM: их проверяют тесты, а UI лишь исполняет
 * решение. Для сайтов проверяем устойчивость отставания. Для файлов при дрейфе
 * 0.3–1.5 с временно меняем скорость. Не чаще одной коррекции в 2 с.
 */

import type { PlaybackAction, PlaybackSample, PlaybackState } from './protocol';
import { clampRate, projectState } from './protocol';

export const SEEK_THRESHOLD_SEC = 1.5;
export const SITE_SEEK_THRESHOLD_SEC = 1;
export const RATE_THRESHOLD_SEC = 0.3;
export const RATE_HOLD_MS = 4000;
export const CORRECTION_COOLDOWN_MS = 2000;

export interface CorrectionInput {
  local: PlaybackSample;
  remote: PlaybackState;
  /** Локальное время получения state (performance.now/Date.now — одно и то же). */
  receivedAt: number;
  now: number;
  /** Когда применялась предыдущая коррекция; 0 — ещё не было. */
  lastCorrectionAt: number;
  /** Явный запрос пользователя на синхронизацию с ведущим. */
  manualSiteSync?: boolean;
}

/**
 * Решение о коррекции. `null` — расхождение в норме или сработал cooldown.
 * Возвращаемое действие применяется без повторной отправки в сеть.
 */
export function planCorrection(input: CorrectionInput): PlaybackAction | null {
  const { local, remote, receivedAt, now, lastCorrectionAt } = input;

  if (lastCorrectionAt !== 0 && now - lastCorrectionAt < CORRECTION_COOLDOWN_MS) {
    return null;
  }

  const projected = projectState(remote, receivedAt, now);
  // У локальных файлов может быть разная длина. Не перезапускаем свой файл
  // с начала, если ведущий уже находится за его концом.
  const atLocalEnd = local.duration > 0 && projected >= local.duration;
  const target = atLocalEnd ? local.duration : projected;
  const shouldPlay = remote.playing && !atLocalEnd;
  if (local.playing !== shouldPlay) {
    return { kind: shouldPlay ? 'play' : 'pause' };
  }

  const drift = local.time - target;
  const distance = Math.abs(drift);
  if (remote.src.mode === 'site') {
    const rate = clampRate(remote.rate);
    if (Math.abs(local.rate - rate) > 0.01) return { kind: 'rate', rate };
    const threshold = shouldPlay && !input.manualSiteSync ? SITE_SEEK_THRESHOLD_SEC : RATE_THRESHOLD_SEC;
    return distance >= threshold ? { kind: 'seek', t: target } : null;
  }
  if (distance > SEEK_THRESHOLD_SEC || (!shouldPlay && distance >= RATE_THRESHOLD_SEC)) {
    return { kind: 'seek', t: target };
  }

  if (shouldPlay && distance >= RATE_THRESHOLD_SEC) {
    // Догоняем или притормаживаем; исходную скорость вернёт UI по holdMs.
    const factor = drift > 0 ? 0.95 : 1.05;
    return {
      kind: 'rate',
      rate: clampRate(remote.rate * factor),
      holdMs: RATE_HOLD_MS,
      restoreRate: remote.rate,
    };
  }

  const rate = clampRate(remote.rate);
  return Math.abs(local.rate - rate) > 0.01 ? { kind: 'rate', rate } : null;
}

/**
 * Перемотка сама может остановить декодер. Для автоматического перехода во
 * время просмотра нужны два разных снимка ведущего и движение кадров гостя.
 * Повторные timeupdate по одному запоздавшему state ничего не подтверждают.
 */
export class SiteSyncGuard {
  private pending?: { remote: PlaybackState; position: number; at: number; direction: number };
  private manual?: PlaybackState;
  private busy = false;
  private settledAt = 0;

  reset(): void {
    this.pending = undefined;
    this.manual = undefined;
  }

  setBusy(busy: boolean, now: number): void {
    if (busy === this.busy) return;
    this.busy = busy;
    this.reset();
    // Дождаться первого нормального интервала timeupdate после возобновления.
    if (!busy) this.settledAt = now + 1000;
  }

  get buffering(): boolean { return this.busy; }

  requestManual(remote: PlaybackState): void {
    this.manual = remote;
  }

  plan(input: CorrectionInput, sample: PlaybackSample, sampledAt: number): PlaybackAction | null {
    const { remote, local, now, receivedAt } = input;
    const manualSiteSync = this.manual === remote;
    this.manual = undefined;
    const action = planCorrection({ ...input, manualSiteSync,
      lastCorrectionAt: manualSiteSync ? 0 : input.lastCorrectionAt });
    if (action?.kind !== 'seek' || !remote.playing || !local.playing) {
      this.pending = undefined;
      return action;
    }
    if (this.busy || (!manualSiteSync && sampledAt < this.settledAt)) return null;
    if (manualSiteSync) {
      this.reset();
      return action;
    }
    // Не экстраполируем пропущенные heartbeat во время обрыва связи.
    if (now - receivedAt > 7000) {
      this.reset();
      return null;
    }
    const direction = Math.sign(action.t! - local.time);
    const previous = this.pending;
    if (!previous || previous.direction !== direction || sampledAt - previous.at > 7000) {
      this.pending = { remote, direction, position: sample.time, at: sampledAt };
      return null;
    }
    if (remote === previous.remote || sampledAt - previous.at < 800 ||
        sample.time <= previous.position || remote.t <= previous.remote.t) return null;
    this.reset();
    return action;
  }
}

/**
 * Ограничитель команд на пира: не больше 5 команд за 5 секунд (§4.5.3).
 * Нужен и на приёме (чтобы шумный пир не дёргал видео), и на отправке.
 */
export class CommandRateLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private windowStartedAt = 0;
  private count = 0;

  constructor(max = 5, windowMs = 5000) {
    this.max = max;
    this.windowMs = windowMs;
  }

  allow(now: number): boolean {
    if (now - this.windowStartedAt >= this.windowMs) {
      this.windowStartedAt = now;
      this.count = 0;
    }
    this.count += 1;
    return this.count <= this.max;
  }

  reset(): void {
    this.windowStartedAt = 0;
    this.count = 0;
  }
}

/** Оценка дрейфа для диагностики в интерфейсе (без принятия решения). */
export function driftSeconds(
  localTime: number,
  remote: PlaybackState,
  receivedAt: number,
  now: number,
): number {
  return localTime - projectState(remote, receivedAt, now);
}
