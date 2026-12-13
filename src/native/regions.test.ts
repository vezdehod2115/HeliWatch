import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectVideoPreview, setRegionSyncPaused, startRegionSync } from './regions';
import { sendTapRegions } from './siteBridge';

vi.mock('./siteBridge', () => ({ sendTapRegions: vi.fn() }));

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
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((stop) => stop());
  setRegionSyncPaused(false);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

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

function syncScene() {
  vi.useFakeTimers();
  const home = Object.assign(element(10, 20, 40, 50), { dataset: { hwRegion: 'home' } });
  const regions: HTMLElement[] = [home];
  const blockers: HTMLElement[] = [];
  const chatCards: HTMLElement[] = [];
  const video = vi.spyOn(element(0, 0, 300, 200), 'getBoundingClientRect');
  const site = { getBoundingClientRect: video };
  const querySelectorAll = vi.fn((selector: string) => selector === '[data-hw-region]'
    ? regions.slice()
    : [...blockers, ...chatCards]);
  const doc = Object.assign(new EventTarget(), {
    hidden: false, documentElement: {}, body: {}, querySelectorAll,
    querySelector: (selector: string) => selector === '[data-hw-block]' ? blockers[0] ?? null
      : selector.includes('is-found') ? site : null,
  });
  const viewport = Object.assign(new EventTarget(), { offsetLeft: 0, offsetTop: 0, scale: 1 });
  const win = Object.assign(new EventTarget(), {
    visualViewport: viewport, setTimeout, clearTimeout, setInterval, clearInterval, devicePixelRatio: 2,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }),
  });
  const resize = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  const mutation = { observe: vi.fn(), disconnect: vi.fn() };
  let resizeChanged: () => void;
  let mutate: (records: Partial<MutationRecord>[]) => void;
  vi.stubGlobal('Node', { ELEMENT_NODE: 1 });
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback: () => void) { resizeChanged = callback; return resize; }
  });
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: typeof mutate) { mutate = callback; return mutation; }
  });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', win);
  const onPayload = vi.fn();
  const getBlocking = vi.fn(() => false);
  const start = () => {
    const stop = startRegionSync(getBlocking, onPayload);
    cleanups.push(stop);
    return stop;
  };
  return {
    home, regions, blockers, chatCards, doc, win, viewport, video, querySelectorAll, onPayload, getBlocking,
    resize, mutation, start, resizeChanged: () => resizeChanged(),
    mutate: (...records: Partial<MutationRecord>[]) => mutate(records),
  };
}

function layer(x: number, selector: string, id?: string) {
  return Object.assign(element(x, 30, 100, 100), {
    dataset: { hwRegion: id }, nodeType: 1, matches: (candidate: string) => candidate.includes(selector),
    querySelector: () => null,
  });
}

function children(added: HTMLElement[], removed: HTMLElement[] = []): Partial<MutationRecord> {
  return { type: 'childList', addedNodes: added as unknown as NodeList, removedNodes: removed as unknown as NodeList };
}

describe('region synchronization', () => {
  it('batches class, style, scroll and resize events, preserving subscriptions and deduplicating payloads', () => {
    const scene = syncScene();
    scene.start();
    vi.advanceTimersByTime(0);
    expect(scene.resize.observe).toHaveBeenCalledTimes(3);
    expect(scene.video).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 30; i++) {
      scene.mutate({ type: 'attributes', attributeName: i % 2 ? 'style' : 'class' });
      scene.win.dispatchEvent(new Event('scroll'));
      scene.viewport.dispatchEvent(new Event('resize'));
      scene.resizeChanged();
    }
    vi.advanceTimersByTime(60);
    expect(scene.querySelectorAll.mock.calls.filter(([selector]) => selector === '[data-hw-region]')).toHaveLength(1);
    expect(scene.video).toHaveBeenCalledTimes(2);
    expect(scene.resize.observe).toHaveBeenCalledTimes(3);
    expect(scene.resize.disconnect).toHaveBeenCalledTimes(0);
    expect(sendTapRegions).toHaveBeenCalledTimes(1);
    expect(scene.onPayload).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(840);
    expect(sendTapRegions).toHaveBeenCalledTimes(2);
    expect(scene.onPayload).toHaveBeenCalledTimes(2);
    expect(scene.video).toHaveBeenCalledTimes(3);
  });

  it('sends new tap zones and preview blockers before a pending ordinary update', () => {
    const scene = syncScene();
    scene.start();
    vi.advanceTimersByTime(1);
    scene.win.dispatchEvent(new Event('resize'));
    const modal = layer(50, '[data-hw-region]', 'modal');
    scene.regions.push(modal);
    scene.blockers.push(modal);
    const wrapper = Object.assign(layer(0, 'wrapper'), { querySelector: () => modal });
    scene.mutate(children([wrapper]));
    vi.advanceTimersByTime(0);
    expect(scene.resize.observe).toHaveBeenCalledTimes(4);
    expect(scene.resize.observe).toHaveBeenLastCalledWith(modal);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({
      blocking: true, preview: null, regions: expect.arrayContaining([expect.objectContaining({ id: 'modal' })]),
    }));

    scene.blockers.pop();
    scene.regions.pop();
    const chat = layer(50, '.hw-fullscreen-chat__card');
    scene.chatCards.push(chat);
    scene.mutate(children([chat], [wrapper]));
    vi.advanceTimersByTime(0);
    expect(scene.resize.unobserve).toHaveBeenCalledExactlyOnceWith(modal);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({ blocking: false, preview: null }));

    scene.chatCards.pop();
    scene.mutate(children([], [chat]));
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({
      preview: expect.objectContaining({ site: true }),
    }));
    expect(scene.onPayload.mock.lastCall).toEqual(vi.mocked(sendTapRegions).mock.lastCall);
  });

  it('updates a preview when an existing blocker moves, and includes DPR and marker changes', () => {
    const scene = syncScene();
    const blocker = layer(400, '[data-hw-block]');
    scene.blockers.push(blocker);
    scene.start();
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({
      blocking: true, dpr: 2, preview: expect.objectContaining({ dpr: 2 }),
    }));
    blocker.getBoundingClientRect = element(50, 30, 100, 100).getBoundingClientRect;
    scene.mutate({ type: 'attributes', attributeName: 'style' });
    vi.advanceTimersByTime(60);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({ blocking: true, preview: null }));
    expect(scene.resize.observe).toHaveBeenCalledTimes(3);

    scene.blockers.pop();
    scene.home.dataset.hwRegion = 'friends';
    scene.win.devicePixelRatio = 3;
    scene.mutate({ type: 'attributes', attributeName: 'data-hw-region' }, { type: 'attributes', attributeName: 'data-hw-block' });
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({
      blocking: false, dpr: 3, preview: expect.objectContaining({ dpr: 3 }),
      regions: [expect.objectContaining({ id: 'friends' })],
    }));
  });

  it('stops work during PiP and hidden states, then sends fresh geometry on each return and screen restart', () => {
    const scene = syncScene();
    scene.doc.hidden = true;
    const stop = scene.start();
    expect(vi.getTimerCount()).toBe(0);
    expect(scene.mutation.observe).toHaveBeenCalledTimes(0);
    scene.doc.hidden = false;
    scene.doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(0);
    scene.win.dispatchEvent(new Event('resize'));
    setRegionSyncPaused(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(scene.resize.disconnect).toHaveBeenCalledTimes(1);
    expect(scene.mutation.disconnect).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(2000);
    expect(scene.video).toHaveBeenCalledTimes(1);

    setRegionSyncPaused(false);
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenCalledTimes(2);
    scene.doc.hidden = true;
    scene.doc.dispatchEvent(new Event('visibilitychange'));
    setRegionSyncPaused(true);
    setRegionSyncPaused(false);
    vi.advanceTimersByTime(2000);
    expect(vi.getTimerCount()).toBe(0);
    expect(scene.video).toHaveBeenCalledTimes(2);
    scene.home.getBoundingClientRect = element(25, 30, 40, 50).getBoundingClientRect;
    scene.doc.hidden = false;
    scene.doc.dispatchEvent(new Event('visibilitychange'));
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenCalledTimes(3);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({
      regions: [expect.objectContaining({ x: 25, y: 30 })],
    }));
    stop();
    scene.start();
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenCalledTimes(4);
  });

  it('resumes with fresh geometry when native background suppression ends while the document stays visible', () => {
    const scene = syncScene();
    scene.start();
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenCalledTimes(1);

    setRegionSyncPaused(true);
    scene.home.getBoundingClientRect = element(25, 30, 40, 50).getBoundingClientRect;
    scene.win.dispatchEvent(new Event('resize'));
    scene.doc.dispatchEvent(new Event('visibilitychange'));
    expect(scene.doc.hidden).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(sendTapRegions).toHaveBeenCalledTimes(1);

    setRegionSyncPaused(false);
    setRegionSyncPaused(true);
    vi.advanceTimersByTime(1000);
    expect(sendTapRegions).toHaveBeenCalledTimes(1);
    setRegionSyncPaused(false);
    vi.advanceTimersByTime(0);
    expect(sendTapRegions).toHaveBeenCalledTimes(2);
    expect(sendTapRegions).toHaveBeenLastCalledWith(expect.objectContaining({
      regions: [expect.objectContaining({ x: 25, y: 30 })],
    }));
  });

  it('cleans up pending work, observers and activity listeners', async () => {
    const scene = syncScene();
    let fontsReady!: () => void;
    Object.assign(scene.doc, { fonts: { ready: new Promise<void>((resolve) => { fontsReady = resolve; }) } });
    const stop = scene.start();
    vi.advanceTimersByTime(0);
    scene.win.dispatchEvent(new Event('orientationchange'));
    expect(vi.getTimerCount()).toBe(2);
    stop();
    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(scene.resize.disconnect).toHaveBeenCalledTimes(1);
    expect(scene.mutation.disconnect).toHaveBeenCalledTimes(1);
    scene.doc.dispatchEvent(new Event('visibilitychange'));
    scene.win.dispatchEvent(new Event('resize'));
    scene.viewport.dispatchEvent(new Event('scroll'));
    setRegionSyncPaused(true);
    setRegionSyncPaused(false);
    fontsReady();
    await Promise.resolve();
    vi.advanceTimersByTime(2000);
    expect(sendTapRegions).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
