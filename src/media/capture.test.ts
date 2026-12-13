import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  captureVideo,
  describeCaptureError,
  fitStreamSize,
  isMkvName,
  preferredCaptureMethod,
} from './capture';

describe('fitStreamSize', () => {
  it('не увеличивает маленькое видео', () => {
    expect(fitStreamSize(640, 360)).toEqual({ width: 640, height: 360 });
  });

  it('вписывает большое видео в 1280 px по длинной стороне', () => {
    expect(fitStreamSize(3840, 2160)).toEqual({ width: 1280, height: 720 });
    expect(fitStreamSize(1080, 1920)).toEqual({ width: 720, height: 1280 });
  });

  it('мусор и нули дают нулевой размер', () => {
    expect(fitStreamSize(0, 1080)).toEqual({ width: 0, height: 0 });
    expect(fitStreamSize(Number.NaN, 1080)).toEqual({ width: 0, height: 0 });
    expect(fitStreamSize(-10, 10)).toEqual({ width: 0, height: 0 });
  });
});

function canvasCaptureFixture() {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const video = Object.assign(new EventTarget(), {
    videoWidth: 640, videoHeight: 360, readyState: 2,
    currentTime: 5, paused: true, ended: false, seeking: false,
  });
  const track = { stop: vi.fn() };
  const drawImage = vi.fn();
  const captureStream = vi.fn(() => new TestStream([track]));
  class TestStream {
    constructor(private tracks: unknown[]) {}
    getTracks() { return this.tracks; }
    getVideoTracks() { return this.tracks; }
  }
  vi.stubGlobal('MediaStream', TestStream);
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    createElement: () => ({ captureStream, getContext: () => ({ drawImage }) }),
  });
  vi.stubGlobal('document', doc);
  const start = () => captureVideo(video as unknown as HTMLVideoElement);
  return { video, doc, track, drawImage, start };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('canvas capture', () => {
  it('publishes an initial frame and refreshes it once per second on pause without requestFrame', async () => {
    const { video, drawImage, track, start } = canvasCaptureFixture();
    const capture = await start();
    expect(capture.kind).toBe('canvas');
    expect(drawImage).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(5000);
    expect(drawImage).toHaveBeenCalledTimes(6);

    video.seeking = true;
    video.dispatchEvent(new Event('seeking'));
    vi.advanceTimersByTime(1000);
    expect(drawImage).toHaveBeenCalledTimes(6);
    video.seeking = false;
    video.currentTime = 20;
    video.dispatchEvent(new Event('seeked'));
    expect(drawImage).toHaveBeenCalledTimes(7);

    capture.dispose();
    capture.dispose();
    expect(track.stop).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    video.dispatchEvent(new Event('loadeddata'));
    vi.advanceTimersByTime(5000);
    expect(drawImage).toHaveBeenCalledTimes(7);
  });

  it('draws the first decoded frame, resumes in the background and slows down again on pause', async () => {
    const { video, doc, drawImage, start } = canvasCaptureFixture();
    video.readyState = 1;
    const capture = await start();
    expect(drawImage).not.toHaveBeenCalled();
    video.readyState = 2;
    video.dispatchEvent(new Event('loadeddata'));
    expect(drawImage).toHaveBeenCalledTimes(1);

    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    video.paused = false;
    video.dispatchEvent(new Event('playing'));
    for (let frame = 0; frame < 5; frame += 1) {
      video.currentTime += 1 / 30;
      vi.advanceTimersByTime(34);
    }
    expect(drawImage).toHaveBeenCalledTimes(6);
    vi.advanceTimersByTime(100);
    expect(drawImage).toHaveBeenCalledTimes(6);

    video.paused = true;
    video.dispatchEvent(new Event('pause'));
    vi.advanceTimersByTime(999);
    expect(drawImage).toHaveBeenCalledTimes(6);
    vi.advanceTimersByTime(1);
    expect(drawImage).toHaveBeenCalledTimes(7);
    capture.dispose();
  });

  it('stops the captured track if the initial canvas draw fails', async () => {
    const { drawImage, track, start } = canvasCaptureFixture();
    drawImage.mockImplementation(() => { throw new Error('draw failed'); });
    await expect(start()).rejects.toThrow(/WebView/);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('isMkvName', () => {
  it('ловит MKV в любом регистре и не путает с MP4', () => {
    expect(isMkvName('movie.mkv')).toBe(true);
    expect(isMkvName('MOVIE.MKV')).toBe(true);
    expect(isMkvName('movie.Mp4')).toBe(false);
    expect(isMkvName('mkv')).toBe(false);
  });
});

describe('preferredCaptureMethod', () => {
  it('выбирает captureStream, если он есть, иначе canvas', () => {
    expect(preferredCaptureMethod({ captureStream: () => undefined })).toBe('captureStream');
    expect(preferredCaptureMethod({ mozCaptureStream: () => undefined })).toBe('captureStream');
    expect(preferredCaptureMethod({})).toBe('canvas');
  });
});

describe('describeCaptureError', () => {
  it('показывает текст ошибки или общую подсказку', () => {
    expect(describeCaptureError(new Error('кодек не поддерживается'))).toBe(
      'кодек не поддерживается',
    );
    expect(describeCaptureError('строка')).toContain('Не удалось захватить видео');
  });
});
