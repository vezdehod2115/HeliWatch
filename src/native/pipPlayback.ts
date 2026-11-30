import './inject/pip-playback.js';

export interface PipPlaybackGuard {
  prepare(video: HTMLVideoElement | null): void;
  enter(): void;
  onPause(video: HTMLVideoElement, reportPause: () => void): boolean;
  holdsPause(video: HTMLVideoElement): boolean;
  isRecovering(video: HTMLVideoElement): boolean;
  cancel(video: HTMLVideoElement): void;
  reset(reportPause: boolean): void;
}

declare global {
  interface Window {
    __heliwatchPipPlayback?: PipPlaybackGuard;
  }
}

export function handlePipPause(video: HTMLVideoElement | null, reportPause: () => void): void {
  if (!video || !window.__heliwatchPipPlayback?.onPause(video, reportPause)) reportPause();
}

export function holdsPipPause(video: HTMLVideoElement | null): boolean {
  return video !== null && window.__heliwatchPipPlayback?.holdsPause(video) === true;
}

export function isPipRecovery(video: HTMLVideoElement | null): boolean {
  return video !== null && window.__heliwatchPipPlayback?.isRecovering(video) === true;
}

export function cancelPipRecovery(video: HTMLVideoElement): void {
  window.__heliwatchPipPlayback?.cancel(video);
}
