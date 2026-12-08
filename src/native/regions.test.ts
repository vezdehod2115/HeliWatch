import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectVideoPreview } from './regions';

function element(x: number, y: number, w: number, h: number, visible = true): HTMLElement {
  return {
    getBoundingClientRect: () => ({ left: x, top: y, width: w, height: h, right: x + w, bottom: y + h }),
    checkVisibility: () => visible,
    readyState: 2,
    videoWidth: 1920,
  } as unknown as HTMLElement;
}
function scene(video: HTMLElement | null, site: HTMLElement | null, blockers: HTMLElement[], chatCards: HTMLElement[] = []) {
  vi.stubGlobal('window', {
    devicePixelRatio: 2,
    visualViewport: { offsetLeft: 10, offsetTop: 20, scale: 1.5 },
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
  });
  vi.stubGlobal('document', {
    querySelector: (selector: string) => selector.includes('video.hw-video') ? video : site,
    querySelectorAll: (selector: string) => [
      ...(selector.includes('[data-hw-block]') ? blockers : []),
      ...(selector.includes('.hw-fullscreen-chat__card') ? chatCards : []),
    ],
  });
}
afterEach(() => vi.unstubAllGlobals());

describe('media artwork crop', () => {
  it('keeps video artwork when permanent room backdrops only surround its hole', () => {
    scene(null, element(10, 100, 300, 200), [
      element(0, 0, 320, 100.4), element(0, 299.7, 320, 400),
      element(0, 100, 10.2, 200), element(309.6, 100, 10, 200),
    ]);
    expect(collectVideoPreview()).toEqual({ id: 'video-preview', site: true, x: 0, y: 80, w: 300, h: 200, dpr: 3 });
  });
  it('refuses capture when a visible search/chat/modal rectangle covers any video pixels', () => {
    scene(null, element(10, 100, 300, 200), [element(0, 200, 320, 500)]);
    expect(collectVideoPreview()).toBeNull();
  });
  it('refuses artwork while a fullscreen chat notice covers the video', () => {
    scene(null, element(0, 0, 800, 400), [], [element(550, 270, 230, 100)]);
    expect(collectVideoPreview()).toBeNull();
  });
  it('ignores hidden overlays and crops the actual local video element', () => {
    scene(element(30, 120, 260, 150), null, [element(0, 0, 320, 700, false)]);
    expect(collectVideoPreview()).toMatchObject({ site: false, x: 20, y: 100, w: 260, h: 150, dpr: 3 });
  });
  it('refuses unloaded or hidden local video and empty rooms', () => {
    const video = element(30, 120, 260, 150);
    Object.assign(video, { readyState: 1 });
    scene(video, null, []);
    expect(collectVideoPreview()).toBeNull();
    scene(element(30, 120, 260, 150, false), null, []);
    expect(collectVideoPreview()).toBeNull();
    scene(null, null, []);
    expect(collectVideoPreview()).toBeNull();
  });
});
