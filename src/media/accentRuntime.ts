/*
 * Рантайм динамического акцента (§2.5): один контроллер на приложение.
 *
 * Shell включает/выключает акцент по настройке, RoomScreen кормит его кадрами
 * из site-WebView (режим A) или из локального `<video>` (режимы B/C), а при
 * выходе из комнаты возвращает базовую палитру. В фоне и PiP самплинг приостановлен.
 */

import {
  ACCENT_SAMPLE_MS,
  AccentController,
  accentFromSiteFrame,
  applyAccentToDocument,
  sampleVideoFrame,
} from './accent';

let controller: AccentController | null = null;
let enabled = true;
let samplingPaused = false;
let tickerActive = false;
let canvas: HTMLCanvasElement | undefined;
let lastVideoFrame: {
  video: HTMLVideoElement;
  src: string;
  srcObject: HTMLVideoElement['srcObject'];
  time: number;
  frames: number;
  sampledAt: number;
} | null = null;

function instance(): AccentController {
  if (!controller) {
    controller = new AccentController({ apply: applyAccentToDocument });
  }
  return controller;
}

export function accentController(): AccentController {
  return instance();
}

/** Включить/выключить акцент по настройке (по умолчанию включён, §2.5). */
export function setAccentEnabled(on: boolean): void {
  const changed = enabled !== on;
  enabled = on;
  instance().setEnabled(on);
  if (typeof document !== 'undefined') document.documentElement.dataset.hwAmbientEnabled = String(on);
  if (changed) {
    clearVideoFrame();
    if (on) sampleCurrentVideo();
  }
}

export function isAccentEnabled(): boolean {
  return enabled;
}

/** Кадр из site-hook (режим A). Tainted canvas приходит как `rgb:null`. */
export function pushSiteFrame(data: unknown): void {
  if (!samplingAllowed() || !instance().canSample()) {
    return;
  }
  const sample = accentFromSiteFrame(data);
  instance().push(sample.rgb, undefined, sample.colors);
}

/** Кадр из локального `<video>` (режимы B/C) или из входящего потока. */
export function pushVideoFrame(video: HTMLVideoElement | null): void {
  sampleVideo(video);
}

function samplingAllowed(): boolean {
  return enabled && !samplingPaused && (typeof document === 'undefined' || !document.hidden);
}

function clearVideoFrame(): void {
  lastVideoFrame = null;
  canvas = undefined;
}

function sampleVideo(video: HTMLVideoElement | null, immediate = false): void {
  if (!video || !samplingAllowed() || video.readyState < 2 || video.seeking) {
    return;
  }
  const previous = lastVideoFrame;
  const src = video.currentSrc;
  const srcObject = video.srcObject;
  const time = video.currentTime;
  const now = Date.now();
  const sameSource = previous?.video === video && previous.src === src && previous.srcObject === srcObject;
  if (sameSource && !immediate && now - previous.sampledAt < ACCENT_SAMPLE_MS) return;
  const force = immediate || !sameSource;
  if (!force && !instance().canSample(now)) return;
  const frames = video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
  if (sameSource && (previous.time === time || (!immediate && frames > 0 && frames === previous.frames))) return;
  if (!sameSource) canvas = undefined;
  canvas ??= document.createElement('canvas');
  const sample = sampleVideoFrame(video, canvas);
  if (sample.tainted) canvas = undefined;
  lastVideoFrame = { video, src, srcObject, time, frames, sampledAt: now };
  instance().push(sample.rgb, now, sample.colors, force);
}

function sampleCurrentVideo(): void {
  if (tickerActive && samplingAllowed()) {
    sampleVideo(document.querySelector<HTMLVideoElement>('video.hw-video'), true);
  }
}

function updateAmbientVisibility(): void {
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.hwAmbientHidden = String(samplingPaused || document.hidden);
  }
}

export function setAccentSamplingPaused(paused: boolean): void {
  if (samplingPaused === paused) return;
  samplingPaused = paused;
  updateAmbientVisibility();
  if (paused) clearVideoFrame();
  else sampleCurrentVideo();
}

/** Сбросить акцент к мятному (выход из комнаты, выключение в настройках). */
export function resetAccent(): void {
  clearVideoFrame();
  instance().reset();
  samplingPaused = false;
  updateAmbientVisibility();
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.hwAmbientPlaying = 'false';
  }
}

/**
 * Самплинг локального видео; последний кадр сохраняется на паузе.
 * Запускается один раз из Shell; возвращает функцию остановки.
 */
export function startAccentTicker(): () => void {
  if (tickerActive || typeof document === 'undefined') {
    return () => undefined;
  }
  tickerActive = true;
  const updateVisibility = () => {
    updateAmbientVisibility();
    if (!document.hidden) sampleCurrentVideo();
  };
  // События media не всплывают. Перехват работает и для видео, добавленного после Shell.
  const onVideoEvent = (event: Event): void => {
    const video = event.target;
    if (!(video instanceof HTMLVideoElement) || !video.matches('video.hw-video')) return;
    if (event.type === 'emptied') {
      if (lastVideoFrame?.video === video) clearVideoFrame();
      return;
    }
    if (event.type === 'timeupdate' && video.paused) return;
    sampleVideo(video, event.type !== 'timeupdate');
  };
  const events = ['emptied', 'loadeddata', 'seeked', 'playing', 'timeupdate'];
  document.addEventListener('visibilitychange', updateVisibility);
  for (const event of events) document.addEventListener(event, onVideoEvent, true);
  updateVisibility();
  return () => {
    document.removeEventListener('visibilitychange', updateVisibility);
    for (const event of events) document.removeEventListener(event, onVideoEvent, true);
    tickerActive = false;
    clearVideoFrame();
  };
}

export { ACCENT_SAMPLE_MS };
