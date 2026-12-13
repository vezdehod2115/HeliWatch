import { afterEach, describe, expect, it, vi } from 'vitest';

class TestVideo extends EventTarget {
  readyState = 2;
  videoWidth = 640;
  videoHeight = 360;
  currentSrc = 'blob:movie';
  srcObject = null;
  currentTime = 0;
  paused = true;
  seeking = false;
  totalVideoFrames = 1;

  matches = () => true;
  getVideoPlaybackQuality = () => ({ totalVideoFrames: this.totalVideoFrames });
}

async function setup(initialVideo: TestVideo | null = null) {
  vi.resetModules();
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const video = initialVideo ?? new TestVideo();
  const drawImage = vi.fn();
  const getImageData = vi.fn(() => ({ data: new Uint8ClampedArray(16 * 16 * 4).fill(160) }));
  const doc = Object.assign(new EventTarget(), {
    hidden: false,
    querySelector: vi.fn(() => initialVideo),
    createElement: vi.fn(() => ({ width: 300, height: 150, getContext: () => ({ drawImage, getImageData }) })),
    documentElement: { dataset: {}, style: { setProperty: vi.fn() } },
  });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('HTMLVideoElement', TestVideo);
  const runtime = await import('./accentRuntime');
  const stop = runtime.startAccentTicker();
  const emit = (type: string) => {
    const event = new Event(type);
    Object.defineProperty(event, 'target', { value: video });
    doc.dispatchEvent(event);
  };
  return { runtime, doc, video, drawImage, getImageData, stop, emit };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('accent runtime', () => {
  it('takes the first frame of a later video and a paused seek without polling during idle', async () => {
    const { doc, video, drawImage, getImageData, stop, emit } = await setup();
    vi.advanceTimersByTime(10_000);
    expect(doc.querySelector).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    emit('loadeddata');
    expect(drawImage).toHaveBeenCalledTimes(1);
    emit('timeupdate');
    vi.advanceTimersByTime(10_000);
    expect(drawImage).toHaveBeenCalledTimes(1);

    video.currentTime = 35;
    video.seeking = true;
    emit('timeupdate');
    video.seeking = false;
    emit('seeked');
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(getImageData).toHaveBeenCalledTimes(2);
    expect(doc.createElement).toHaveBeenCalledTimes(1);

    stop();
    video.currentTime = 50;
    emit('seeked');
    expect(drawImage).toHaveBeenCalledTimes(2);
  });

  it('throttles playing video and skips repeated frames until a new frame is decoded', async () => {
    const { video, drawImage, stop, emit } = await setup(new TestVideo());
    expect(drawImage).toHaveBeenCalledTimes(1);
    video.paused = false;
    emit('playing');

    video.currentTime = 0.5;
    vi.advanceTimersByTime(1500);
    emit('timeupdate');
    expect(drawImage).toHaveBeenCalledTimes(1);
    video.totalVideoFrames += 1;
    video.currentTime = 1;
    emit('timeupdate');
    expect(drawImage).toHaveBeenCalledTimes(2);

    video.totalVideoFrames += 1;
    video.currentTime = 2;
    emit('timeupdate');
    expect(drawImage).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1500);
    emit('timeupdate');
    expect(drawImage).toHaveBeenCalledTimes(3);
    stop();
  });

  it('resumes from the current frame after visibility, PiP and setting changes', async () => {
    const { runtime, doc, video, drawImage, stop, emit } = await setup(new TestVideo());
    const style = doc.documentElement.style;
    style.setProperty.mockClear();
    doc.hidden = true;
    doc.dispatchEvent(new Event('visibilitychange'));
    video.currentTime = 3;
    emit('seeked');
    runtime.pushSiteFrame({ rgb: { r: 255, g: 20, b: 10 } });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(style.setProperty).not.toHaveBeenCalled();

    doc.hidden = false;
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(drawImage).toHaveBeenCalledTimes(2);
    runtime.setAccentSamplingPaused(true);
    video.currentTime = 5;
    emit('seeked');
    expect(drawImage).toHaveBeenCalledTimes(2);
    runtime.setAccentSamplingPaused(false);
    expect(drawImage).toHaveBeenCalledTimes(3);

    runtime.setAccentEnabled(false);
    video.currentTime = 10;
    emit('seeked');
    expect(drawImage).toHaveBeenCalledTimes(3);
    runtime.setAccentEnabled(true);
    expect(drawImage).toHaveBeenCalledTimes(4);
    stop();
  });

  it('keeps the palette in a backgrounded WebView that reports visible and reads the paused frame on return', async () => {
    const { runtime, doc, video, drawImage, stop, emit } = await setup(new TestVideo());
    const { style, dataset } = doc.documentElement;
    const accent = runtime.accentController().currentAccent;
    style.setProperty.mockClear();

    runtime.setAccentSamplingPaused(true);
    video.paused = false;
    video.currentTime = 12;
    vi.advanceTimersByTime(1500);
    emit('timeupdate');
    video.paused = true;
    emit('seeked');
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(doc.hidden).toBe(false);
    expect(dataset).toMatchObject({ hwAmbientHidden: 'true' });
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(style.setProperty).not.toHaveBeenCalled();
    expect(runtime.accentController().currentAccent).toBe(accent);

    // An app-state change while PiP remains active keeps the combined pause flag true.
    runtime.setAccentSamplingPaused(true);
    expect(drawImage).toHaveBeenCalledTimes(1);
    runtime.setAccentSamplingPaused(false);
    expect(dataset).toMatchObject({ hwAmbientHidden: 'false' });
    expect(drawImage).toHaveBeenCalledTimes(2);

    // A fast PiP round trip can leave currentTime unchanged on a paused video.
    runtime.setAccentSamplingPaused(true);
    runtime.setAccentSamplingPaused(false);
    expect(drawImage).toHaveBeenCalledTimes(3);

    runtime.setAccentSamplingPaused(true);
    runtime.resetAccent();
    expect(dataset).toMatchObject({ hwAmbientHidden: 'false', hwAmbientFrame: 'false' });
    expect(drawImage).toHaveBeenCalledTimes(3);
    emit('loadeddata');
    expect(drawImage).toHaveBeenCalledTimes(4);
    stop();
  });
});
