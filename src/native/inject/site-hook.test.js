import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pipSource from './pip-playback.js?raw';
import source from './site-hook.js?raw';
import framesSource from './site-frames.js?raw';
import qualitySource from './site-quality.js?raw';
import { applySiteEvent } from '../../features/site/applySiteEvent';
import { EMPTY_STATUS } from '../../features/site/types';
import { canStartSitePlayback, planSiteAlignment } from '../../features/room/sitePlayback';

class Target {
  listeners = new Map();

  addEventListener(type, listener, options) {
    const entries = this.listeners.get(type) ?? [];
    entries.push({ listener, options });
    this.listeners.set(type, entries);
  }

  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((entry) => entry.listener !== listener));
  }

  dispatchEvent(event) {
    this.emit(event.type, this);
    return true;
  }

  emit(type, target) {
    const event = { type, target, preventDefault: vi.fn(), stopPropagation: vi.fn() };
    for (const { listener } of this.listeners.get(type) ?? []) {
      listener(event);
    }
    return event;
  }
}

function element(properties = {}) {
  const classes = new Set();
  const declarations = new Map();
  return Object.assign(new Target(), {
    nodeType: 1,
    isConnected: true,
    querySelectorAll: () => [],
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    style: {
      getPropertyValue: (name) => declarations.get(name) ?? '',
      setProperty: vi.fn((name, value) => declarations.set(name, value)),
      removeProperty: (name) => declarations.delete(name),
    },
    appendChild: vi.fn(function (child) {
      child.parentNode = child.parentElement = this;
    }),
    remove() { this.parentNode = this.parentElement = null; },
  }, properties);
}

function rect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function video(properties = {}) {
  return element({
    tagName: 'VIDEO',
    currentSrc: 'https://cdn.example/clip.mp4',
    isConnected: true,
    readyState: 4,
    paused: false,
    muted: false,
    volume: 1,
    duration: 42,
    currentTime: 0,
    videoWidth: 1280,
    videoHeight: 720,
    rect: rect(0, 90, 400, 300),
    getBoundingClientRect() { return this.rect; },
    ...properties,
  });
}

// Исполняем тот же raw-скрипт, который Kotlin загружает в WebView, а команды
// и события проверяем через публичный API и HeliNative, не через внутренние функции.
function load({ href = 'https://m.youtube.com/watch?v=clip', videos = [video()], frames = [], viewport, dpr, search = false, configureWindow, configureDocument } = {}) {
  const messages = [];
  const location = new URL(href);
  const document = Object.assign(new Target(), {
    readyState: 'complete',
    title: 'Видео',
    documentElement: element(),
    body: element(),
    head: element(),
    querySelectorAll: (selector) => selector === 'iframe' ? frames : selector === 'video' || selector === 'video,audio' ? videos : [],
    createElement: () => element({ getContext: () => null }),
  });
  document.head.parentElement = document.body.parentElement = document.documentElement;
  configureDocument?.(document);
  const observers = [];
  class Observer {
    targets = new Map();
    constructor(notify) { this.notify = notify; observers.push(this); }
    observe(target, options) { this.targets.set(target, options); }
    disconnect() { this.targets.clear(); }
  }
  const mutate = (...records) => {
    for (const observer of observers) {
      const observed = records.map(record => ({ addedNodes: [], removedNodes: [], ...record })).filter(({ type, target, attributeName }) => {
        for (let node = target; node; node = node === document.documentElement ? document : node.parentElement) {
          const options = observer.targets.get(node);
          if (!options || (node !== target && !options.subtree)) continue;
          if (type === 'attributes' ? options.attributeFilter?.includes(attributeName) : options[type]) return true;
        }
        return false;
      });
      if (observed.length) observer.notify(observed);
    }
  };
  const window = Object.assign(new Target(), {
    innerWidth: 400,
    innerHeight: 800,
    outerWidth: 400,
    outerHeight: 800,
    screen: { width: 400, height: 800 },
    Event: class { constructor(type) { this.type = type; } },
    Element: class { attachShadow({ mode }) {
      const root = element({ host: this });
      if (mode === 'open') this.shadowRoot = root;
      return root;
    } },
    __heliwatchSearch: search,
    visualViewport: viewport,
    devicePixelRatio: dpr,
    getComputedStyle: (node) => ({ opacity: '1', visibility: 'visible', ...node.computedStyle }),
    HeliNative: { post: (json) => messages.push(JSON.parse(json)) },
    setTimeout,
    clearTimeout,
  });
  configureWindow?.(window);
  runInNewContext(`${pipSource}\n${qualitySource}\n${framesSource}\n${source}`, {
    document,
    window,
    location,
    Date,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    MutationObserver: Observer,
  });
  const hook = window.__heliwatch;
  return {
    document,
    window,
    location,
    hook,
    messages,
    mutate,
    browse: (on = true) => hook.apply({ cmd: 'setBrowse', on }),
    confirm: (expectedHref = location.href) => hook.apply({ cmd: 'confirmSelection', href: expectedHref }),
    availability: () => messages.filter((message) => message.t === 'selection').at(-1),
    selected: () => messages.filter((message) => message.t === 'video' && message.event === 'selected'),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('video in open shadow DOM (VK Video)', () => {
  const vkUrl = 'https://vkvideo.ru/video-1_2';

  it('resumes the new shadow video immediately when VK replaces it during a pause', () => {
    const old = video({ paused: true, play: vi.fn() });
    const replacement = video({ paused: true, play: vi.fn(function () { this.paused = false; }) });
    const videos = [old];
    const host = element();
    host.shadowRoot = element({ host, querySelectorAll: s => s === 'video' ? videos : [] });
    const page = load({ href: vkUrl, videos: [], configureDocument(doc) {
      doc.querySelectorAll = s => s === '*' ? [host] : [];
    } });
    old.isConnected = false;
    videos[0] = replacement;
    page.mutate({ type: 'childList', target: host.shadowRoot, addedNodes: [replacement], removedNodes: [old] });
    expect(page.hook.apply({ cmd: 'play' })).toBe(true);
    expect(old.play).not.toHaveBeenCalled();
    expect(replacement.play).toHaveBeenCalledOnce();
    expect(page.messages.at(-1)).toMatchObject({ event: 'remote-play', playing: true });
  });

  it.each(['abort', 'throw', 'pause', 'silent'])('retries an interrupted VK resume once (%s)', async reason => {
    const clip = video({ paused: true, currentTime: 12, playbackRate: 1.25, play: vi.fn(function () {
      this.paused = false;
      this.emit('play');
      this.emit('playing');
      return Promise.resolve();
    }) });
    clip.play.mockImplementationOnce(function () {
      if (reason === 'abort') return Promise.reject({ name: 'AbortError' });
      if (reason === 'throw') throw Object.assign(new Error(), { name: 'AbortError' });
      if (reason === 'pause') {
        this.paused = false;
        setTimeout(() => { this.paused = true; this.emit('pause'); }, 120);
        return Promise.resolve();
      }
    });
    const page = load({ href: vkUrl, videos: [clip] });
    page.hook.apply({ cmd: 'play' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(clip.play).toHaveBeenCalledTimes(2);
    expect(page.document.listeners.get('pointerdown')).toHaveLength(0);
    expect(clip).toMatchObject({ paused: false, currentTime: 12, playbackRate: 1.25 });
    expect(page.messages.some(m => m.event === 'play' || m.event === 'pause' || m.t === 'note')).toBe(false);
    expect(page.messages.filter(m => m.event === 'remote-play').at(-1)?.playing).toBe(true);
  });

  it('honours a new explicit pause while waiting to retry and a later manual pause after a successful play', async () => {
    const clip = video({ paused: true, play: vi.fn(function () {
      this.paused = false;
      return Promise.resolve();
    }), pause() { this.paused = true; this.emit('pause'); } });
    const page = load({ href: vkUrl, videos: [clip] });
    page.hook.apply({ cmd: 'play' });
    await vi.advanceTimersByTimeAsync(100);
    clip.pause();
    page.hook.apply({ cmd: 'pause' });
    await vi.advanceTimersByTimeAsync(1200);
    expect(clip.play).toHaveBeenCalledOnce();
    page.hook.apply({ cmd: 'play' });
    await vi.advanceTimersByTimeAsync(1200);
    expect(page.document.listeners.get('pointerdown')).toHaveLength(0);
    clip.pause();
    await vi.advanceTimersByTimeAsync(1200);
    expect(clip.play).toHaveBeenCalledTimes(2);
    expect(page.messages.filter(m => m.t === 'video').at(-1)).toMatchObject({ event: 'pause', playing: false });
  });

  it.each(['pause', 'pointerdown', 'source', 'page', 'detached', 'denied', 'other site', 'exhausted'])(
    'does not keep trying to resume after %s', async reason => {
      const clip = video({ paused: true, pause: vi.fn(), play: vi.fn(() => Promise.reject({
        name: reason === 'denied' ? 'NotAllowedError' : 'AbortError',
      })) });
      const page = load({ href: reason === 'other site' ? 'https://example.com/' : vkUrl, videos: [clip] });
      page.hook.apply({ cmd: 'play' });
      if (reason === 'pause') page.hook.apply({ cmd: 'pause' });
      if (reason === 'pointerdown') page.document.emit('pointerdown');
      if (reason === 'source') clip.currentSrc = 'blob:new';
      if (reason === 'page') page.location.pathname = '/video-1_3';
      if (reason === 'detached') clip.isConnected = false;
      await vi.advanceTimersByTimeAsync(3000);
      expect(clip.play).toHaveBeenCalledTimes(reason === 'exhausted' ? 2 : 1);
      expect(clip.paused).toBe(true);
      if (reason === 'pause') expect(page.messages.at(-1)).toMatchObject({ event: 'remote-pause', playing: false });
    },
  );

  it('starts the VK shadow video with a source child before currentSrc and metadata exist', () => {
    const url = 'https://vkvideo.ru/video-1_2';
    const main = video({ tagName: 'VIDEO', currentSrc: '', src: '', readyState: 0,
      videoWidth: 0, videoHeight: 0, paused: true, muted: true,
      querySelector: () => ({ src: 'blob:vk-local-source' }),
      play: vi.fn(function () {
        this.currentSrc = 'blob:vk-local-source';
        this.readyState = 4;
        this.videoWidth = 1280;
        this.videoHeight = 720;
        this.paused = false;
        this.emit('loadedmetadata');
        this.emit('playing');
      }),
    });
    const empty = video({ currentSrc: '', src: '', readyState: 0, videoWidth: 0,
      videoHeight: 0, paused: true, play: vi.fn() });
    const host = element();
    host.shadowRoot = element({ host, querySelectorAll: s => /^(video|video,audio)$/.test(s) ? [main, empty] : [] });
    const page = load({ href: url, videos: [], configureWindow(window) { window.__heliwatchPlayer = []; },
      configureDocument(doc) {
        host.parentElement = doc.body;
        const query = doc.querySelectorAll;
        doc.querySelectorAll = s => s === '*' ? [host] : query(s);
      } });
    page.hook.apply({ cmd: 'setWindow', on: true, x: 10, y: 100, w: 360, h: 203 });
    page.hook.samplePlayback();
    const status = () => page.messages.reduce((state, data) =>
      applySiteEvent(state, { t: 'page', event: data.t, data }), { ...EMPTY_STATUS, url });
    expect(status().video).toMatchObject({ found: false, src: 'blob:vk-local-source', startable: true });
    expect(canStartSitePlayback(url, status())).toBe(true);
    page.hook.apply({ cmd: 'play' });
    expect(main.play).toHaveBeenCalledOnce();
    expect(empty.play).not.toHaveBeenCalled();
    expect(status().video).toMatchObject({ found: true, playing: true, muted: false });
  });

  it('discovers nested shadow media, confirms and adopts the same video, and frames across shadow hosts', () => {
    const main = video({ tagName: 'VIDEO', pause: vi.fn(), play: vi.fn() });
    const host = element();
    const innerHost = element();
    const shadow = element({ host, querySelectorAll: (s) => s === '*' ? [innerHost] : [] });
    const inner = element({ host: innerHost, querySelectorAll: (s) => /^(video|video,audio)$/.test(s) ? [main] : [] });
    host.shadowRoot = shadow;
    innerHost.shadowRoot = inner;
    innerHost.getRootNode = () => shadow;
    main.getRootNode = () => inner;
    const page = load({ href: 'https://vkvideo.ru/video-1_2', videos: [], search: true, configureDocument(doc) {
      host.parentElement = doc.body;
      const query = doc.querySelectorAll;
      doc.querySelectorAll = (s) => s === '*' ? [host] : query(s);
    } });
    vi.advanceTimersByTime(150);
    expect(page.availability()).toMatchObject({ selectable: true });
    expect(page.confirm()).toBe(true);
    expect(page.selected().at(-1)).toMatchObject({ found: true, count: 1, player: [] });
    page.hook.apply({ cmd: 'adoptPlayback', document: 42, player: [] });
    expect(page.hook.apply({ cmd: 'setWindow', on: true, x: 5, y: 40, w: 360, h: 203, fullscreen: true })).toBe(true);
    expect(main.classList.contains('hw-frame-video')).toBe(true);
    expect(host.classList.contains('hw-frame-plain')).toBe(true);
    expect(innerHost.classList.contains('hw-frame-plain')).toBe(true);
    const sheet = inner.appendChild.mock.calls.at(-1)[0];
    expect(sheet.textContent).toContain(':host-context(html.hw-framed) .hw-frame-video');
    expect(sheet.textContent).toContain(':host-context(html.hw-framed.hw-fill-crop) video.hw-frame-video{object-fit:cover !important;}');
    expect(sheet.textContent).toContain('zoom:1 !important;');
    sheet.remove();
    page.mutate({ type: 'childList', target: inner });
    vi.advanceTimersByTime(40);
    expect(sheet.parentNode).toBe(inner);
    page.hook.apply({ cmd: 'pause' });
    page.hook.apply({ cmd: 'seek', t: 17 });
    expect(main.pause).toHaveBeenCalledOnce();
    expect(main.currentTime).toBe(17);
    expect(main.muted).toBe(false);
    page.hook.apply({ cmd: 'setWindow', on: false });
    expect(sheet.parentNode).toBeNull();
    expect(host.classList.contains('hw-frame-plain')).toBe(false);
  });

  it('discovers a shadow root created after injection and rejects a hidden host', () => {
    const host = element();
    const main = video({ tagName: 'VIDEO' });
    const page = load({ href: 'https://vkvideo.ru/video-1_2', videos: [], search: true, configureDocument(doc) {
      host.parentElement = doc.body;
      const query = doc.querySelectorAll;
      doc.querySelectorAll = (s) => s === '*' ? [host] : query(s);
    } });
    vi.advanceTimersByTime(150);
    expect(page.availability()?.selectable).toBe(false);
    page.window.Element.prototype.attachShadow.call(host, { mode: 'open' }).querySelectorAll =
      (s) => /^(video|video,audio)$/.test(s) ? [main] : [];
    main.getRootNode = () => host.shadowRoot;
    vi.advanceTimersByTime(2700);
    expect(page.availability()?.selectable).toBe(true);
    host.computedStyle = { opacity: '0' };
    expect(page.confirm()).toBe(false);
    host.computedStyle = {};
    host.isConnected = main.isConnected = false;
    page.mutate({ type: 'childList', target: page.document.body, removedNodes: [host] });
    vi.advanceTimersByTime(2700);
    expect(page.availability()?.selectable).toBe(false);
  });

  it('discovers an existing nested root when its detached host is inserted', () => {
    const clip = video();
    const host = element({ isConnected: false });
    const page = load({ videos: [] });
    const shadow = page.window.Element.prototype.attachShadow.call(host, { mode: 'open' });
    const child = element({ isConnected: false });
    const inner = page.window.Element.prototype.attachShadow.call(child, { mode: 'open' });
    shadow.querySelectorAll = (selector) => selector === '*' ? [child] : [];
    inner.querySelectorAll = (selector) => selector === 'video' ? [clip] : [];
    host.isConnected = child.isConnected = true;
    page.mutate({ type: 'childList', target: page.document.body, addedNodes: [host] });
    vi.advanceTimersByTime(120);
    expect(page.messages.filter(({ t }) => t === 'video').at(-1)).toMatchObject({ found: true, count: 1 });
  });
});

describe('Google result links in search', () => {
  const href = 'https://www.google.com/search?q=film';
  function result(heading = true) {
    return element({ querySelector: () => heading ? element() : null });
  }
  function searchPage(options = {}) {
    const links = [result(), result(false)];
    const page = load({ href, search: true, videos: [], ...options, configureDocument(document) {
      const query = document.querySelectorAll;
      document.querySelectorAll = (selector) => selector === 'a[href]' ? links : query(selector);
    } });
    return { ...page, links };
  }

  it('makes heading links continuous without changing their address or adding click interception', () => {
    const page = searchPage();
    const [link, menu] = page.links;
    expect(link.classList.contains('hw-search-result')).toBe(true);
    expect(menu.classList.contains('hw-search-result')).toBe(false);
    expect(page.document.documentElement.classList.contains('hw-search-results')).toBe(true);
    const style = page.document.documentElement.appendChild.mock.calls.map(([node]) => node)
      .find(node => node.id === '__heliwatch_search_results');
    expect(style.textContent).toContain('display:block !important');
    expect(page.document.listeners.has('click')).toBe(false);
    const next = result();
    page.links.push(next);
    page.mutate({ type: 'childList', target: page.document.body, addedNodes: [next] });
    vi.advanceTimersByTime(120);
    expect(next.classList.contains('hw-search-result')).toBe(true);
    expect(page.document.documentElement.appendChild.mock.calls.filter(([node]) => node === style)).toHaveLength(1);
    page.location.pathname = '/preferences';
    page.mutate({ type: 'childList', target: page.document.body });
    vi.advanceTimersByTime(120);
    expect(page.document.documentElement.classList.contains('hw-search-results')).toBe(false);
  });

  it.each([
    { search: false }, { href: 'https://www.google.com/' },
    { href: 'https://www.google.com.other.example/search?q=film' },
    { href: 'https://film.example/search?q=film' },
    { configureWindow(window) { window.top = {}; } },
  ])('leaves other pages, playback and embedded frames unchanged (%j)', (options) => {
    const page = searchPage(options);
    expect(page.links.some(link => link.classList.contains('hw-search-result'))).toBe(false);
    expect(page.document.documentElement.appendChild.mock.calls.some(([node]) => node.id === '__heliwatch_search_results')).toBe(false);
  });
});

it('samples a still frame once, refreshes after a paused seek and reports an unreadable source once', () => {
  const clip = video({ paused: true });
  const page = load({ videos: [clip] });
  const pixels = new Uint8Array(16 * 16 * 4);
  const colors = [[240, 30, 40], [30, 50, 230], [30, 200, 70], [220, 180, 30]];
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    pixels.set([...colors[(x < 8 ? 0 : 1) + (y < 8 ? 0 : 2)], 255], (y * 16 + x) * 4);
  }
  const getImageData = vi.fn(() => ({ data: pixels }));
  page.document.createElement = () => element({ getContext: () => ({ drawImage() {}, getImageData }) });
  vi.advanceTimersByTime(1500);
  expect(page.messages.filter(m => m.t === 'frame').at(-1)?.colors).toEqual(colors.map(([r, g, b]) => ({ r, g, b })));
  vi.advanceTimersByTime(4000);
  expect(getImageData).toHaveBeenCalledTimes(1);
  clip.currentTime = 12;
  clip.emit('seeked');
  vi.advanceTimersByTime(1500);
  expect(getImageData).toHaveBeenCalledTimes(2);
  getImageData.mockImplementation(() => { throw Object.assign(new Error('tainted'), { name: 'SecurityError' }); });
  clip.paused = false;
  clip.emit('playing');
  vi.advanceTimersByTime(3000);
  expect(page.messages.filter(m => m.t === 'frame').at(-1)).toMatchObject({ rgb: null, tainted: true });
  expect(getImageData).toHaveBeenCalledTimes(3);
});

function embedded(parent, frames, options = {}) {
  let child;
  let childWindow;
  function dispatch(page, sourceWindow, data) {
    setTimeout(() => {
      for (const { listener } of page.window.listeners.get('message') ?? []) listener({ source: sourceWindow, data });
    }, 0);
  }
  const parentWindow = { postMessage: (data) => dispatch(parent, childWindow, data) };
  child = load({
    href: 'https://player.other-domain.example/embed/film',
    search: true,
    ...options,
    configureWindow(window) {
      childWindow = window;
      window.parent = parentWindow;
      window.postMessage = (data) => dispatch(child, parentWindow, data);
    },
  });
  const frame = element({
    src: child.location.href, contentWindow: child.window, isConnected: true,
    getBoundingClientRect() { return this.rect; }, rect: rect(0, 90, 400, 300),
  });
  frames.push(frame);
  return { child, frame };
}

describe('cross-origin embedded players', () => {
  it('relays VK resume and slow seek acknowledgement through the selected iframe', async () => {
    const frames = [];
    const clip = video({ paused: true, play: vi.fn(function () { this.paused = false; }) });
    clip.play.mockImplementationOnce(() => Promise.reject({ name: 'AbortError' }));
    const page = load({ videos: [], frames });
    embedded(page, frames, { href: 'https://vkvideo.ru/video_ext.php?id=2', search: false, videos: [clip] });
    await vi.advanceTimersByTimeAsync(300);
    page.hook.apply({ cmd: 'play' });
    await vi.advanceTimersByTimeAsync(400);
    expect(clip.play).toHaveBeenCalledTimes(2);
    clip.seeking = true;
    page.hook.apply({ cmd: 'seek', t: 17 });
    vi.advanceTimersByTime(2400);
    expect(page.messages.filter(m => m.t === 'video').at(-1)).toMatchObject({ seeking: true, time: 17 });
    clip.seeking = false;
    clip.emit('seeked');
    vi.advanceTimersByTime(30);
    expect(page.messages.filter(m => m.t === 'video').at(-1)).toMatchObject({
      event: 'remote-seek', seeking: false, time: 17, playing: true,
    });
    expect(page.messages.some(m => m.event === 'seeked')).toBe(false);
  });

  it.each([0, 1, 2])('bootstraps Allplay with no media source through its own API (%s iframe levels)', (depth) => {
    const url = 'https://aida-lordfilm.lol/';
    const clip = video({ currentSrc: '', src: '', readyState: 0, videoWidth: 0, videoHeight: 0,
      paused: true, play: vi.fn(() => Promise.reject(new Error('No media source'))) });
    const owner = { media: clip, play: vi.fn(function () {
      clip.src = 'blob:fresh-allplay-source';
      clip.readyState = 4;
      clip.videoWidth = 1280;
      clip.videoHeight = 720;
      clip.paused = false;
      clip.emit('loadedmetadata');
      clip.emit('playing');
    }) };
    const choice = { url: 'https://player.other-domain.example/embed/film', index: 0 };
    const frames = [];
    const page = load({ href: url, videos: depth ? [] : [clip], frames,
      configureWindow(window) {
        window.__heliwatchPlayer = Array.from({ length: depth }, () => choice);
        if (!depth) window.player = owner;
      } });
    let leaf = page;
    let children = frames;
    for (let i = 0; i < depth; i++) {
      const next = [];
      const result = embedded(leaf, children, { search: false, videos: i === depth - 1 ? [clip] : [], frames: next });
      result.frame.loading = 'lazy';
      leaf = result.child;
      children = next;
    }
    // Allplay publishes window.player only after its bundle initializes; .allplay
    // on the replacement media element is absent on the real site.
    leaf.window.player = owner;
    page.hook.apply({ cmd: 'setWindow', on: true, x: 10, y: 100, w: 360, h: 203 });
    vi.advanceTimersByTime(1500);
    const status = () => page.messages.reduce((state, data) =>
      applySiteEvent(state, { t: 'page', event: data.t, data }), { ...EMPTY_STATUS, url });
    expect(status().video).toMatchObject({ found: false, count: 1, src: '', startable: true });
    expect(canStartSitePlayback(url, status())).toBe(true);
    page.hook.apply({ cmd: 'play' });
    vi.advanceTimersByTime(80);
    expect(owner.play).toHaveBeenCalledOnce();
    expect(clip.play).not.toHaveBeenCalled();
    expect(status().video).toMatchObject({ found: true, playing: true });
    expect(frames.every(frame => frame.loading === 'eager')).toBe(true);
    const network = { by: 'host', seq: 1, playing: true, t: 15, rate: 1,
      src: { mode: 'site', url, duration: 42 } };
    expect(planSiteAlignment(url, status(), network, 1000, 1000)).toEqual([{ kind: 'seek', t: 15 }]);
  });

  it('does not start an unrelated player or claim an empty media element is startable', () => {
    const clip = video({ currentSrc: '', src: '', readyState: 0, videoWidth: 0, paused: true });
    const unrelated = { media: video(), play: vi.fn() };
    const page = load({ videos: [clip], configureWindow(window) { window.player = unrelated; } });
    expect(page.messages.filter(m => m.t === 'video').at(-1)).toMatchObject({ startable: false });
    const status = page.messages.reduce((state, data) =>
      applySiteEvent(state, { t: 'page', event: data.t, data }), EMPTY_STATUS);
    expect(canStartSitePlayback(page.location.href, status)).toBe(false);
    expect(unrelated.play).not.toHaveBeenCalled();
  });

  it.each([false, true])('waits for the selected iframe before probing quality (cancel=%s)', (cancel) => {
    const main = video();
    main.hls = {
      media: main, levels: [{ height: 360 }, { height: 720 }], currentLevel: 0, manualLevel: -1,
      get autoLevelEnabled() { return this.manualLevel === -1; },
      set loadLevel(value) { this.manualLevel = value; },
    };
    const frames = [];
    const choice = [{ url: 'https://player.other-domain.example/embed/film', index: 0 }];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames,
      configureWindow(window) { window.__heliwatchPlayer = choice; } });
    page.hook.apply({ cmd: 'setWindow', on: true, x: 10, y: 100, w: 360, h: 203 });
    expect(page.hook.apply({ cmd: 'probeQuality', sessionId: 9, href: page.location.href })).toBe(true);
    if (cancel) page.hook.apply({ cmd: 'closeQuality', sessionId: 9 });
    embedded(page, frames, { search: false, videos: [main] });
    vi.advanceTimersByTime(1300);
    const results = page.messages.filter(({ t }) => t === 'quality');
    if (cancel) expect(results).toEqual([]);
    else expect(results.at(-1)).toMatchObject({ sessionId: 9, provider: 'hls', status: 'ready' });
  });

  it.each([1, 2])('получает качество из перенесённого плеера через %s iframe без подмены адреса страницы', (depth) => {
    const main = video();
    const hls = {
      media: main,
      levels: [{ width: 640, height: 360, bitrate: 500000 }, { width: 1280, height: 720, bitrate: 1500000 }],
      currentLevel: 0,
      manualLevel: -1,
      get autoLevelEnabled() { return this.manualLevel === -1; },
      get loadLevel() { return this.manualLevel; },
      set loadLevel(value) { this.manualLevel = value; },
    };
    main.hls = hls;
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames, search: true });
    let leaf = page;
    let children = frames;
    for (let i = 0; i < depth; i++) {
      const next = [];
      leaf = embedded(leaf, children, { videos: i === depth - 1 ? [main] : [], frames: next }).child;
      children = next;
    }
    vi.advanceTimersByTime(1300);
    expect(page.confirm()).toBe(true);
    vi.advanceTimersByTime(80);
    const choice = page.selected().at(-1);
    expect(page.hook.apply({ cmd: 'probeQuality', sessionId: 1, href: page.location.href })).toBe(false);
    expect(page.messages.filter(({ t }) => t === 'quality')).toEqual([]);
    expect(page.hook.apply({ cmd: 'adoptPlayback', document: 42, player: choice.player })).toBe(true);
    page.hook.apply({ cmd: 'setWindow', on: true, x: 10, y: 100, w: 360, h: 203 });
    vi.advanceTimersByTime(1200);
    expect(page.hook.apply({ cmd: 'probeQuality', sessionId: 2, href: page.location.href })).toBe(true);
    vi.advanceTimersByTime(80);
    const result = page.messages.filter(({ t }) => t === 'quality').at(-1);
    expect(result).toMatchObject({ document: 42, sessionId: 2, status: 'ready', provider: 'hls' });
    const hd = result.options.find(({ label }) => label === '720p');
    expect(hd).toBeDefined();
    expect(page.hook.apply({ cmd: 'setQuality', sessionId: 2, requestId: 3, id: hd.id })).toBe(true);
    vi.advanceTimersByTime(80);
    expect(hls.manualLevel).toBe(1);
    expect(page.messages.filter(({ t }) => t === 'quality').at(-1))
      .toMatchObject({ selected: hd.id, result: { requestId: 3, outcome: 'selected' } });
    expect(page.hook.apply({ cmd: 'closeQuality', sessionId: 2 })).toBe(true);
    vi.advanceTimersByTime(80);
    const count = page.messages.filter(({ t }) => t === 'quality').length;
    vi.advanceTimersByTime(1500);
    expect(page.messages.filter(({ t }) => t === 'quality')).toHaveLength(count);
    expect(page.hook.apply({ cmd: 'probeQuality', sessionId: 4, href: 'https://films.example/old-page' })).toBe(false);
    expect(hls.manualLevel).toBe(1);
  });

  it.each([0, 1, 2])('adopts the confirmed search document without replacing its video (%s iframe levels)', (depth) => {
    const url = 'https://films.example/film/123';
    const main = video({ tagName: 'VIDEO', paused: true, pause: vi.fn(),
      play: vi.fn(function () { this.paused = false; this.emit('playing'); }),
    });
    const frames = [];
    const page = load({ href: url, videos: depth ? [] : [main], frames, search: true });
    let leaf = page;
    let children = frames;
    for (let i = 0; i < depth; i++) {
      const next = [];
      leaf = embedded(leaf, children, { videos: i === depth - 1 ? [main] : [], frames: next }).child;
      children = next;
    }
    vi.advanceTimersByTime(1300);
    expect(page.confirm()).toBe(true);
    vi.advanceTimersByTime(80);
    const choice = page.selected().at(-1);
    expect(choice?.player).toHaveLength(depth);
    const other = video({ tagName: 'VIDEO', muted: true, play: vi.fn() });
    const alternate = embedded(page, frames, { videos: [other] }).child;
    const source = main.currentSrc;
    page.messages.length = 0;
    // The native transport may reorder object keys during JSON serialization.
    const transported = choice.player.map(({ url, index }) => ({ index, url }));
    expect(page.hook.apply({ cmd: 'adoptPlayback', document: 42, player: transported })).toBe(true);
    page.hook.apply({ cmd: 'setWindow', on: true, x: 10, y: 100, w: 360, h: 203 });
    vi.advanceTimersByTime(1200);
    page.hook.apply({ cmd: 'play' });
    vi.advanceTimersByTime(80);
    expect(main.play).toHaveBeenCalledOnce();
    expect(main.currentSrc).toBe(source);
    expect(main.classList.contains('hw-frame-video')).toBe(true);
    expect(main.muted).toBe(false);
    leaf.document.emit('volumechange', main);
    expect(main.muted).toBe(false);
    expect(page.messages.filter(({ t, found }) => t === 'video' && found).at(-1))
      .toMatchObject({ document: 42, player: choice.player, playing: true, src: source });
    page.hook.apply({ cmd: 'pause' });
    page.hook.apply({ cmd: 'seek', t: 12 });
    page.hook.apply({ cmd: 'setRate', rate: 1.5 });
    vi.advanceTimersByTime(80);
    expect(main.pause).toHaveBeenCalledOnce();
    expect(main.currentTime).toBe(12);
    expect(main.playbackRate).toBe(1.5);
    expect(leaf.window.__heliwatchSearch).toBe(false);
    expect(alternate.window.__heliwatchSearch).toBe(true);
    other.muted = false;
    alternate.document.emit('volumechange', other);
    expect(other.muted).toBe(true);
    expect(other.play).not.toHaveBeenCalled();
    expect(page.hook.apply({ cmd: 'adoptPlayback', document: 43, player: choice.player })).toBe(false);
  });

  it.each([false, true])('starts a reloaded selected player before metadata (iframe=%s)', (nested) => {
    const url = 'https://films.example/film/123';
    const searchFrames = [];
    const search = load({ href: url, videos: nested ? [] : [video()], frames: searchFrames, search: true });
    if (nested) embedded(search, searchFrames);
    vi.advanceTimersByTime(1200);
    expect(search.confirm()).toBe(true);
    vi.advanceTimersByTime(30);
    const selected = search.selected().at(-1);
    expect(selected).toMatchObject({ found: true, href: url });

    // This is a new document, as in search -> room, with no metadata until play().
    const clip = video({ currentSrc: '', src: 'https://cdn.example/reloaded.m3u8',
      preload: 'none', readyState: 0, videoWidth: 0, videoHeight: 0, paused: true,
      play: vi.fn(function () {
        this.readyState = 1;
        this.videoWidth = 1280;
        this.videoHeight = 720;
        this.paused = false;
        this.emit('loadedmetadata');
        this.emit('playing');
      }),
    });
    const frames = [];
    const room = load({ href: url, videos: nested ? [] : [clip], frames,
      configureWindow(window) { window.__heliwatchPlayer = selected.player; } });
    if (nested) embedded(room, frames, { search: false, videos: [clip] });
    clip.emit('loadstart');
    vi.advanceTimersByTime(1200);
    const status = () => room.messages.reduce((state, data) =>
      applySiteEvent(state, { t: 'page', event: data.t, data }), { ...EMPTY_STATUS, url });
    expect(status().video).toMatchObject({ found: false, count: 1, src: clip.src });
    const network = { by: 'host', seq: 1, playing: true, t: 10, rate: 1,
      src: { mode: 'site', url, duration: 42, player: selected.player } };
    expect(planSiteAlignment(url, status(), network, 1000, 1000)).toBeNull();
    expect(canStartSitePlayback(url, { ...status(), url: 'https://films.example/previous' })).toBe(false);
    expect(canStartSitePlayback(url, { ...status(), loading: true })).toBe(false);
    expect(canStartSitePlayback(url, status())).toBe(true);
    room.hook.apply({ cmd: 'play' });
    vi.advanceTimersByTime(30);
    expect(clip.play).toHaveBeenCalledOnce();
    expect(status().video).toMatchObject({ found: true, playing: true });
    expect(planSiteAlignment(url, status(), network, 1000, 1000)).toEqual([{ kind: 'seek', t: 10 }]);
  });

  it('selects a playing iframe while keeping the film page URL and requiring explicit confirmation', () => {
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames, search: true });
    const { child } = embedded(page, frames);
    vi.advanceTimersByTime(300);
    expect(page.availability()).toMatchObject({ selectable: true, href: page.location.href });
    expect(page.selected()).toEqual([]);
    expect(page.confirm()).toBe(true);
    vi.advanceTimersByTime(30);
    expect(page.selected()).toEqual([expect.objectContaining({
      found: true, href: page.location.href, src: 'https://cdn.example/clip.mp4', width: 1280,
    })]);
    expect(child.messages).toEqual([]); // Only the root document talks to the native bridge.
  });

  it('rejects a hidden, removed or changed player and an old page confirmation', () => {
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames, search: true });
    const { child, frame } = embedded(page, frames);
    vi.advanceTimersByTime(300);
    frame.computedStyle = { visibility: 'hidden' };
    expect(page.confirm()).toBe(false);
    frame.computedStyle = {};
    child.hook.probe();
    vi.advanceTimersByTime(1100);
    expect(page.availability()?.selectable).toBe(true);
    expect(page.confirm()).toBe(true);
    frame.src = 'https://different.example/embed';
    vi.advanceTimersByTime(30);
    expect(page.selected()).toEqual([]);
    frame.isConnected = false;
    vi.advanceTimersByTime(1100);
    expect(page.availability()?.selectable).toBe(false);
    expect(page.confirm('https://films.example/old')).toBe(false);
  });

  it('confirms through multiple iframe levels without leaking the embedded URL into navigation', () => {
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames, search: true });
    const innerFrames = [];
    const { child: middle } = embedded(page, frames, { videos: [], frames: innerFrames });
    embedded(middle, innerFrames);
    vi.advanceTimersByTime(1500);
    expect(page.availability()?.selectable).toBe(true);
    expect(page.confirm()).toBe(true);
    vi.advanceTimersByTime(50);
    expect(page.selected()).toHaveLength(1);
    expect(page.selected()[0].href).toBe(page.location.href);
    expect(page.messages.filter(({ t }) => t === 'hook-ready').every(({ href }) => href === page.location.href)).toBe(true);
  });

  it('frames the iframe and routes pause, seek, volume and PiP to its own video', () => {
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames });
    const clip = video({ pause: vi.fn(), play: vi.fn(() => Promise.resolve()) });
    page.hook.apply({ cmd: 'setWindow', on: true, x: 12, y: 200, w: 360, h: 203, dpr: 1 });
    const { child, frame } = embedded(page, frames, { search: false, videos: [clip] });
    vi.advanceTimersByTime(300);
    expect(frame.classList.contains('hw-frame-video')).toBe(true);
    expect(child.document.documentElement.style.getPropertyValue('--hw-vw')).toBe('100vw');
    expect(page.hook.apply({ cmd: 'pause' })).toBe(true);
    expect(page.hook.apply({ cmd: 'seek', t: 17 })).toBe(true);
    expect(page.hook.apply({ cmd: 'setVolume', volume: 0.4 })).toBe(true);
    page.hook.setPip(true);
    vi.advanceTimersByTime(30);
    expect(clip.pause).toHaveBeenCalledTimes(1);
    expect(clip.currentTime).toBe(17);
    expect(clip.volume).toBe(0.4);
    expect(child.document.documentElement.classList.contains('hw-pip')).toBe(true);
    expect(page.messages.filter(({ t }) => t === 'video').at(-1)).toMatchObject({ found: true, width: 1280 });
    frame.isConnected = false;
    vi.advanceTimersByTime(1100);
    expect(page.messages.filter(({ t }) => t === 'video').at(-1)).toMatchObject({ found: false, playing: false });
  });

  it('keeps the room window visible while switching iframe players', () => {
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames });
    const clip = video();
    const { child, frame } = embedded(page, frames, { search: false, videos: [clip] });
    vi.advanceTimersByTime(300);
    expect(page.messages.some(({ t, found }) => t === 'video' && found)).toBe(true);

    page.messages.length = 0;
    expect(page.hook.apply({ cmd: 'selectPlayer', player: [{ url: new URL(frame.src).origin + new URL(frame.src).pathname, index: 0 }] })).toBe(true);
    expect(page.messages.some(({ t, found }) => t === 'video' && found === false)).toBe(false);
    vi.advanceTimersByTime(30);
    expect(page.messages.filter(({ t, found }) => t === 'video' && found).length).toBeGreaterThan(0);
    expect(child.hook.samplePlayback()).toBe(true);
  });

  it('does not hide an iframe for a transient not-found sample, but clears a sustained loss', () => {
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames });
    const clip = video();
    const { child } = embedded(page, frames, { search: false, videos: [clip] });
    vi.advanceTimersByTime(300);
    expect(page.messages.filter(({ t, found }) => t === 'video' && found).length).toBeGreaterThan(0);

    clip.readyState = 0;
    child.hook.samplePlayback();
    vi.advanceTimersByTime(50);
    expect(page.messages.some(({ t, event }) => t === 'video' && event === 'lost')).toBe(false);

    clip.readyState = 4;
    child.hook.samplePlayback();
    vi.advanceTimersByTime(50);
    expect(page.messages.some(({ t, event }) => t === 'video' && event === 'lost')).toBe(false);

    clip.readyState = 0;
    child.hook.samplePlayback();
    vi.advanceTimersByTime(5200);
    expect(page.messages.filter(({ t }) => t === 'video').at(-1)).toMatchObject({ found: false, event: 'lost' });
  });

  it('uses the visible embedded player when another player tab retains a hidden video', () => {
    const frames = [];
    const hidden = video({ rect: rect(0, 0, 0, 0), paused: true });
    const page = load({ href: 'https://films.example/film/123', videos: [hidden], frames });
    const clip = video({ pause: vi.fn() });
    embedded(page, frames, { search: false, videos: [clip] });
    vi.advanceTimersByTime(300);
    expect(page.hook.apply({ cmd: 'pause' })).toBe(true);
    vi.advanceTimersByTime(30);
    expect(clip.pause).toHaveBeenCalledOnce();
  });

  it('rejects confirmation if the nested source changes before the command reaches it', () => {
    const frames = [];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames, search: true });
    const clip = video();
    embedded(page, frames, { videos: [clip] });
    vi.advanceTimersByTime(300);
    expect(page.confirm()).toBe(true);
    clip.currentSrc = 'https://cdn.example/replacement.mp4';
    vi.advanceTimersByTime(30);
    expect(page.selected()).toEqual([]);
    expect(page.confirm()).toBe(true);
    vi.advanceTimersByTime(30);
    expect(page.selected()).toHaveLength(1);
    expect(page.selected()[0].src).toBe(clip.currentSrc);
  });

  it('ignores messages from windows outside the document iframe tree', () => {
    const page = load({ href: 'https://films.example/film/123', videos: [], search: true });
    const event = { source: {}, data: { channel: 'heliwatch-frame-v1', id: 'foreign', data: {
      event: { t: 'selection', selectable: true, key: 1, href: 'https://unrelated.example/' },
    } } };
    for (const { listener } of page.window.listeners.get('message')) listener(event);
    vi.advanceTimersByTime(300);
    expect(page.availability()?.selectable).toBe(false);
    expect(page.confirm()).toBe(false);
    expect(page.selected()).toEqual([]);
  });

  it('restores the chosen lazy iframe with its fresh token and pauses the default local player', () => {
    const frames = [];
    const main = video({ currentSrc: 'https://cdn.example/player-1.mp4', pause: vi.fn(function () { this.paused = true; }) });
    const path = [{ url: 'https://player.other-domain.example/embed/film', index: 0 }];
    const page = load({ href: 'https://films.example/film/123', videos: [main], frames,
      configureWindow(window) { window.__heliwatchPlayer = path; } });
    const clip = video({ currentSrc: 'https://cdn.example/player-2.mp4', pause: vi.fn() });
    const { frame } = embedded(page, frames, { search: false, videos: [clip] });
    frame.src = '';
    frame.getAttribute = (name) => name === 'data-src' ? 'https://player.other-domain.example/embed/film?token=fresh-on-this-device' : null;
    page.hook.apply({ cmd: 'setWindow', on: true, x: 10, y: 100, w: 360, h: 203 });
    vi.advanceTimersByTime(1200);
    expect(frame.src).toContain('token=fresh-on-this-device');
    expect(main.pause).toHaveBeenCalledOnce();
    expect(frame.classList.contains('hw-frame-video')).toBe(true);
    expect(page.messages.filter(({ t, found }) => t === 'video' && found).every(({ src }) => src === clip.currentSrc)).toBe(true);
    expect(page.messages.filter(({ t }) => t === 'video').at(-1)?.player).toEqual(path);
    page.hook.probe();
    expect(page.messages.filter(({ t }) => t === 'hook-ready').at(-1)?.videoCount).toBe(2);
    page.hook.apply({ cmd: 'seek', t: 13 });
    vi.advanceTimersByTime(30);
    expect(clip.currentTime).toBe(13);
    expect(main.currentTime).toBe(0);
  });

  it('restores a nested choice without reporting the default player from an intermediate document', () => {
    const frames = [];
    const choice = { url: 'https://player.other-domain.example/embed/film', index: 0 };
    const page = load({ href: 'https://films.example/film/123', videos: [], frames,
      configureWindow(window) { window.__heliwatchPlayer = [choice, choice]; } });
    const innerFrames = [];
    const defaultClip = video({ currentSrc: 'https://cdn.example/default.mp4', pause: vi.fn(function () { this.paused = true; }) });
    const { child: middle } = embedded(page, frames, { search: false, videos: [defaultClip], frames: innerFrames });
    const chosen = video({ currentSrc: 'https://cdn.example/chosen.mp4', pause: vi.fn() });
    embedded(middle, innerFrames, { search: false, videos: [chosen] });
    page.hook.apply({ cmd: 'setWindow', on: true, x: 0, y: 100, w: 360, h: 203 });
    vi.advanceTimersByTime(1500);
    const samples = page.messages.filter(({ t, found }) => t === 'video' && found);
    expect(samples.length).toBeGreaterThan(0);
    expect(samples.every(({ src }) => src === chosen.currentSrc)).toBe(true);
    expect(samples.at(-1).player).toEqual([choice, choice]);
    expect(defaultClip.pause).toHaveBeenCalledOnce();
  });

  it('keeps the chosen player when the site rotates its iframe mirror', () => {
    const frames = [];
    const path = [{ url: 'https://player.other-domain.example/embed/film', index: 0 }];
    const page = load({ href: 'https://films.example/film/123', videos: [], frames,
      configureWindow(window) { window.__heliwatchPlayer = path; } });
    const clip = video({ currentSrc: 'https://cdn.example/chosen.mp4', pause: vi.fn() });
    const { frame } = embedded(page, frames, { search: false, videos: [clip] });
    frame.getAttribute = (name) => name === 'data-src' ? path[0].url + '?token=device-local' : null;
    frame.src = 'https://rotated-mirror.example/film?token=device-local';
    page.hook.apply({ cmd: 'setWindow', on: true, x: 10, y: 100, w: 360, h: 203 });
    vi.advanceTimersByTime(1200);
    expect(frame.src).toBe('https://rotated-mirror.example/film?token=device-local');
    expect(frame.classList.contains('hw-frame-video')).toBe(true);
    expect(page.messages.filter(({ t, found }) => t === 'video' && found).at(-1)?.player).toEqual(path);
    page.hook.apply({ cmd: 'seek', t: 17 });
    vi.advanceTimersByTime(30);
    expect(clip.currentTime).toBe(17);
  });

  it('keeps an explicitly selected main-document player instead of switching to an iframe', () => {
    const frames = [];
    const main = video({ currentSrc: 'https://cdn.example/player-1.mp4', readyState: 0, videoWidth: 0 });
    const page = load({ href: 'https://films.example/film/123', videos: [main], frames,
      configureWindow(window) { window.__heliwatchPlayer = []; } });
    embedded(page, frames, { search: false });
    vi.advanceTimersByTime(1200);
    expect(page.messages.some(({ t, found }) => t === 'video' && found)).toBe(false);
    main.readyState = 4;
    main.videoWidth = 1280;
    page.hook.samplePlayback();
    expect(page.messages.filter(({ t }) => t === 'video').at(-1)).toMatchObject({ found: true, src: main.currentSrc, player: [] });
  });
});

describe('authoritative site playback samples', () => {
  it('distinguishes buffering and seeking from a deliberate pause', () => {
    const clip = video();
    const page = load({ videos: [clip] });
    clip.emit('waiting');
    page.hook.samplePlayback();
    expect(page.messages.at(-1)).toMatchObject({ playing: true, buffering: true, seeking: false });
    clip.emit('canplay');
    expect(page.messages.at(-1)).toMatchObject({ buffering: false });
    clip.readyState = 2;
    clip.seeking = true;
    clip.emit('seeking');
    expect(page.messages.at(-1)).toMatchObject({ playing: true, buffering: true, seeking: true });
    clip.seeking = false;
    clip.paused = true;
    clip.emit('pause');
    expect(page.messages.at(-1)).toMatchObject({ playing: false, buffering: false, seeking: false });
  });

  it('suppresses only the final matching seeked even when a segment took several seconds to load', () => {
    const clip = video({ currentTime: 2, seeking: true });
    const page = load({ videos: [clip] });
    page.hook.apply({ cmd: 'seek', t: 10 });
    page.hook.apply({ cmd: 'seekBy', delta: 10 });
    vi.advanceTimersByTime(4200);
    clip.emit('seeked'); // superseded seek, still seeking to the second position
    clip.seeking = false;
    clip.currentTime = 20.04;
    clip.emit('seeked');
    expect(page.messages.at(-1)).toMatchObject({ event: 'remote-seek', seeking: false, time: 20.04 });
    expect(page.messages.some(m => m.event === 'seeked')).toBe(false);
    clip.emit('seeked');
    expect(page.messages.at(-1).event).toBe('seeked');
  });

  it.each(['different position', 'new source', 'emptied'])('allows a manual seek after %s', reason => {
    const clip = video();
    const page = load({ videos: [clip] });
    page.hook.apply({ cmd: 'seek', t: 8 });
    vi.advanceTimersByTime(1200);
    if (reason === 'different position') clip.currentTime = 15;
    if (reason === 'new source') clip.currentSrc = 'blob:different';
    if (reason === 'emptied') clip.emit('emptied');
    clip.emit('seeked');
    expect(page.messages.at(-1).event).toBe('seeked');
  });

  it('не публикует запоздалое подтверждение setRate и пропускает ручную смену', () => {
    const media = video({ playbackRate: 1 });
    const page = load({ videos: [media] });
    page.hook.apply({ cmd: 'setRate', rate: 0.95 });
    vi.advanceTimersByTime(1500);
    media.emit('ratechange');
    media.emit('ratechange');
    media.playbackRate = 1.25;
    media.emit('ratechange');
    expect(page.messages.filter(({ event }) => event === 'ratechange')).toEqual([
      expect.objectContaining({ rate: 1.25 }),
    ]);
  });

  it('publishes a fresh full sample for an initially paused video without media events', () => {
    const clip = video({ paused: true, currentTime: 11, duration: 125, playbackRate: 1.25 });
    const page = load({ videos: [clip] });
    page.messages.length = 0; // Native session starts after the initial found event was already sent.
    vi.advanceTimersByTime(3000);
    expect(page.messages.filter(({ t }) => t === 'video')).toEqual([]);
    expect(page.hook.samplePlayback()).toBe(true);
    expect(page.messages).toEqual([expect.objectContaining({
      t: 'video', event: 'sample', count: 1, found: true, playing: false,
      time: 11, duration: 125, rate: 1.25, muted: false,
      width: 1280, height: 720, src: clip.currentSrc,
    })]);
    expect(clip.paused).toBe(true);
  });

  it('tags samples and media events with the captured document token after the global marker changes', () => {
    const clip = video({ paused: true });
    const page = load({ videos: [clip], configureWindow(window) { window.__heliwatchDocument = 7; } });
    page.messages.length = 0;
    page.window.__heliwatchDocument = 8;
    expect(page.hook.samplePlayback()).toBe(true);
    clip.emit('timeupdate');
    const samples = page.messages.filter(({ t }) => t === 'video');
    expect(samples.map(({ event, document }) => ({ event, document }))).toEqual([
      { event: 'sample', document: 7 },
      { event: 'timeupdate', document: 7 },
    ]);
    expect(page.window.__heliwatchDocument).toBe(8);
  });
});

describe('inject work under DOM churn', () => {
  function trackDOM(document) {
    const queries = { full: 0, video: 0, age: 0 };
    const query = document.querySelectorAll;
    document.querySelectorAll = (selector) => {
      if (selector === '*') queries.full++;
      if (selector === 'video') queries.video++;
      if (selector.includes('age-gate')) queries.age++;
      return query(selector);
    };
    return queries;
  }

  it('bounds DOM queries and canvas reads across playing, paused and hidden phases', () => {
    const clip = video();
    const canvasReads = vi.fn(() => ({ data: new Uint8Array(16 * 16 * 4) }));
    let queries;
    const page = load({ videos: [clip], configureDocument(document) {
      queries = trackDOM(document);
      document.createElement = () => element({ getContext: () => ({ drawImage() {}, getImageData: canvasReads }) });
    } });
    const leaf = element({ childElementCount: 0 });
    const phases = [];
    function exercise(playing) {
      const before = { ...queries };
      const reads = canvasReads.mock.calls.length;
      for (let i = 0; i < 50; i++) {
        page.mutate({ type: 'childList', target: page.document.body, addedNodes: [leaf] });
        if (playing) {
          clip.currentTime += 0.2;
          clip.emit('timeupdate');
        }
        vi.advanceTimersByTime(200);
      }
      phases.push({ full: queries.full - before.full, video: queries.video - before.video,
        age: queries.age - before.age, canvas: canvasReads.mock.calls.length - reads });
    }
    exercise(true);
    clip.paused = true;
    clip.emit('pause');
    exercise(false);
    page.document.hidden = true;
    page.document.emit('visibilitychange');
    exercise(false);
    expect(phases).toEqual([
      { full: 0, video: 0, age: 0, canvas: 7 },
      { full: 0, video: 0, age: 1, canvas: 1 },
      { full: 0, video: 0, age: 0, canvas: 0 },
    ]);
  });

  it('discovers a player inserted while hidden and samples its frame after visibility returns', () => {
    const videos = [];
    const page = load({ videos });
    page.document.hidden = true;
    page.document.emit('visibilitychange');
    const clip = video({ paused: true });
    videos.push(clip);
    page.mutate({ type: 'childList', target: page.document.body, addedNodes: [clip] });
    const read = vi.fn(() => ({ data: new Uint8Array(16 * 16 * 4) }));
    page.document.createElement = () => element({ getContext: () => ({ drawImage() {}, getImageData: read }) });
    vi.advanceTimersByTime(4000);
    expect(read).not.toHaveBeenCalled();
    expect(page.messages.some(({ event }) => event === 'found')).toBe(false);
    page.document.hidden = false;
    page.document.emit('visibilitychange');
    vi.advanceTimersByTime(1500);
    expect(page.messages.some(({ event }) => event === 'found')).toBe(true);
    expect(read).toHaveBeenCalledOnce();
  });

  it('suspends the palette on Android background callbacks while the document reports visible', () => {
    const clip = video();
    const page = load({ videos: [clip], configureDocument(document) { document.hidden = false; } });
    const read = vi.fn(() => ({ data: new Uint8Array(16 * 16 * 4) }));
    page.document.createElement = () => element({ getContext: () => ({ drawImage() {}, getImageData: read }) });
    vi.advanceTimersByTime(1500);
    expect(read).toHaveBeenCalledOnce();

    page.hook.prepareBackgroundPlayback();
    page.hook.prepareBackgroundPlayback();
    vi.advanceTimersByTime(5000); // Beyond the playback recovery guard.
    expect(read).toHaveBeenCalledOnce();
    expect(page.hook.apply({ cmd: 'seek', t: 18 })).toBe(true);
    expect(clip.currentTime).toBe(18);

    page.hook.endBackgroundPlayback();
    page.hook.endBackgroundPlayback();
    vi.advanceTimersByTime(1500);
    expect(read).toHaveBeenCalledTimes(2);

    page.hook.prepareBackgroundPlayback();
    page.hook.resetPipPlayback(false);
    vi.advanceTimersByTime(1500);
    expect(read).toHaveBeenCalledTimes(3);

    page.hook.prepareBackgroundPlayback();
    expect(page.hook.setPip(true)).toBe(true);
    page.hook.endBackgroundPlayback();
    vi.advanceTimersByTime(1500);
    expect(read).toHaveBeenCalledTimes(3);
    expect(page.hook.setPip(false)).toBe(true);
    vi.advanceTimersByTime(1500);
    expect(read).toHaveBeenCalledTimes(4);

    page.hook.preparePipPlayback(); // Android can decline the button-triggered transition.
    vi.advanceTimersByTime(3000);
    expect(read.mock.calls.length).toBeGreaterThan(4);

    const beforePipExit = read.mock.calls.length;
    page.hook.prepareBackgroundPlayback();
    page.hook.setPip(true);
    page.hook.setPip(false);
    vi.advanceTimersByTime(1500);
    expect(read).toHaveBeenCalledTimes(beforePipExit);
    page.hook.resetPipPlayback(true);
    vi.advanceTimersByTime(1500);
    expect(read).toHaveBeenCalledTimes(beforePipExit + 1);
  });

  it('keeps the palette suspended when the player switches to a newly discovered iframe in the background', () => {
    const frames = [];
    const page = load({ frames, videos: [], configureDocument(document) { document.hidden = false; } });
    const inner = [];
    const { child: middle } = embedded(page, frames, { search: false, frames: inner, videos: [] });
    function addPlayer() {
      const clip = video({ play: vi.fn(function () { this.paused = false; return Promise.resolve(); }) });
      const read = vi.fn(() => ({ data: new Uint8Array(16 * 16 * 4) }));
      const player = embedded(middle, inner, { search: false, videos: [clip], configureDocument(document) {
        document.hidden = false;
        document.createElement = () => element({ getContext: () => ({ drawImage() {}, getImageData: read }) });
      } });
      return { ...player, clip, read };
    }
    const first = addPlayer();
    vi.advanceTimersByTime(1500);
    expect(first.read).toHaveBeenCalledOnce();
    page.hook.prepareBackgroundPlayback();
    vi.advanceTimersByTime(30);
    first.clip.paused = true;
    first.clip.emit('pause');
    vi.advanceTimersByTime(1500);
    expect(first.clip.play).toHaveBeenCalledOnce();
    expect(first.read).toHaveBeenCalledOnce();

    first.frame.isConnected = false;
    const next = addPlayer();
    vi.advanceTimersByTime(5500);
    expect(next.read).not.toHaveBeenCalled();
    expect(page.hook.apply({ cmd: 'seek', t: 21 })).toBe(true);
    vi.advanceTimersByTime(30);
    expect(next.clip.currentTime).toBe(21);

    page.hook.endBackgroundPlayback();
    vi.advanceTimersByTime(1500);
    expect(next.read).toHaveBeenCalledOnce();
  });

  it('keeps a paused deeply nested player controllable and stops empty-frame sampling', () => {
    const frames = [];
    const page = load({ frames, videos: [] });
    const inner = [];
    const { child: middle } = embedded(page, frames, { search: false, frames: inner, videos: [] });
    const clip = video({ paused: true });
    embedded(middle, inner, { search: false, videos: [clip] });
    const empty = embedded(page, frames, { search: false, videos: [] }).child;
    const sent = vi.spyOn(empty.window.parent, 'postMessage');
    vi.advanceTimersByTime(7000);
    expect(sent.mock.calls.filter(([packet]) => packet.data.event?.t === 'video')).toHaveLength(0);
    expect(page.hook.apply({ cmd: 'seek', t: 23 })).toBe(true);
    vi.advanceTimersByTime(50);
    expect(clip.currentTime).toBe(23);
  });

  it('detects a delayed age gate and clears it when the setting is disabled', () => {
    let gate;
    const page = load({ videos: [], configureDocument(document) {
      const query = document.querySelectorAll;
      document.querySelectorAll = (selector) => selector.includes('age-gate') && gate ? [gate] : query(selector);
    } });
    gate = { textContent: 'Sign in to confirm your age', getClientRects: () => [{}] };
    vi.advanceTimersByTime(11000);
    expect(page.messages.filter(({ t }) => t === 'age-gate').at(-1)).toMatchObject({ detected: true });
    expect(page.hook.apply({ cmd: 'setAgeGate', on: false })).toBe(true);
    expect(page.messages.at(-1)).toMatchObject({ t: 'age-gate', detected: false });
  });
});

describe('выбор ролика через site-hook', () => {
  it('независимый WebView сразу ищет варианты и оставляет предпросмотр без звука', () => {
    const clip = video({ tagName: 'VIDEO' });
    const page = load({ videos: [clip], search: true });
    expect(clip.muted).toBe(true);
    vi.advanceTimersByTime(200);
    expect(page.availability()).toMatchObject({ selectable: true, href: page.location.href });
    clip.muted = false;
    page.document.emit('volumechange', clip);
    expect(clip.muted).toBe(true);
    expect(page.confirm()).toBe(true);
    expect(page.selected()).toHaveLength(1);
    expect(clip.muted).toBe(true);
  });

  it('не принимает autoplay, касание или drag за подтверждение и не отменяет прокрутку', () => {
    const clip = video({ muted: true });
    const page = load({ videos: [clip] });
    page.browse();
    expect(page.availability()).toMatchObject({ selectable: true, href: page.location.href });
    for (const type of ['pointerdown', 'pointerup', 'touchstart', 'click', 'dragstart', 'wheel']) {
      expect(page.document.listeners.has(type)).toBe(false);
      expect(page.window.listeners.has(type)).toBe(false);
      page.document.emit(type);
    }
    const scroll = page.document.emit('scroll');
    expect(page.document.listeners.get('scroll')[0].options).toMatchObject({ passive: true });
    expect(scroll.preventDefault).not.toHaveBeenCalled();
    expect(scroll.stopPropagation).not.toHaveBeenCalled();
    vi.advanceTimersByTime(8000);
    expect(page.selected()).toEqual([]);
    expect(clip.muted).toBe(true);

    clip.muted = false;
    clip.emit('playing');
    vi.advanceTimersByTime(4500);
    expect(page.selected()).toEqual([]);
  });

  it.each([
    'https://www.google.com/search?q=video',
    'https://m.youtube.com/',
    'https://www.youtube.com/results?search_query=video',
    'https://m.youtube.com/feed/subscriptions',
    'https://m.youtube.com/watch?list=playlist',
  ])('не предлагает превью на %s даже с метаданными и большой площадью', (href) => {
    const page = load({ href });
    page.browse();
    expect(page.availability()).toMatchObject({ selectable: false, href });
    expect(page.confirm()).toBe(false);
    expect(page.selected()).toEqual([]);
  });

  it('выдаёт снапшот видимого плеера только после команды, и удерживает его для управления', () => {
    const main = video({ paused: true, readyState: 1, muted: true, volume: 0 });
    const preview = video({ currentSrc: 'https://cdn.example/preview.mp4', rect: rect(0, 500, 200, 160) });
    const page = load({ videos: [preview, main] });
    expect(page.confirm()).toBe(false);
    expect(page.availability()).toBeUndefined();
    page.browse();
    expect(page.availability()?.selectable).toBe(true);
    expect(page.confirm()).toBe(true);
    expect(page.selected()).toHaveLength(1);
    expect(page.selected()[0]).toMatchObject({
      v: 1,
      href: page.location.href,
      src: main.currentSrc,
      playing: false,
      muted: false,
      width: 1280,
      height: 720,
    });
    expect(main.volume).toBe(1);

    page.browse(false);
    vi.advanceTimersByTime(5000);
    expect(page.hook.apply({ cmd: 'seek', t: 10 })).toBe(true);
    expect(main.currentTime).toBe(10);
    expect(preview.currentTime).toBe(0);
    expect(page.confirm()).toBe(false);
    expect(page.selected()).toHaveLength(1);
  });

  it('обновляет доступность после метаданных и прокрутки, повторно валидирует перед выбором', () => {
    const clip = video({ readyState: 0 });
    const page = load({ videos: [clip], href: 'https://example.com/article' });
    page.browse();
    expect(page.availability()?.selectable).toBe(false);
    clip.readyState = 1;
    page.document.emit('loadedmetadata', clip);
    vi.advanceTimersByTime(200);
    expect(page.availability()?.selectable).toBe(true);

    clip.rect = rect(0, -240, 400, 300);
    expect(page.confirm()).toBe(false);
    expect(page.availability()?.selectable).toBe(false);
    clip.rect = rect(0, 90, 400, 300);
    page.document.emit('scroll');
    vi.advanceTimersByTime(200);
    expect(page.availability()?.selectable).toBe(true);

    clip.currentSrc = 'https://cdn.example/replacement.mp4';
    expect(page.confirm()).toBe(false);
    expect(page.selected()).toEqual([]);
    expect(page.confirm()).toBe(true);
    expect(page.selected()[0].src).toBe(clip.currentSrc);
  });

  it('распознаёт новую страницу YouTube и не принимает команду со старого URL', () => {
    const clip = video();
    const search = 'https://m.youtube.com/results?search_query=video';
    const page = load({ href: search, videos: [clip] });
    page.browse();
    expect(page.availability()?.selectable).toBe(false);

    const watch = 'https://m.youtube.com/watch?v=clip';
    page.location.href = watch;
    vi.advanceTimersByTime(1700); // pushState не вызывает popstate.
    expect(page.availability()).toMatchObject({ selectable: true, href: watch });
    const watchMessages = page.messages.filter((message) => message.href === watch);
    expect(watchMessages.map((message) => message.t)).toEqual(['hook-ready', 'selection']);
    expect(page.selected()).toEqual([]);

    const next = 'https://m.youtube.com/watch?v=next';
    page.location.href = next;
    expect(page.confirm(watch)).toBe(false); // Прежде, чем сработал опрос адреса.
    expect(page.availability()).toMatchObject({ selectable: true, href: next });
    expect(page.selected()).toEqual([]);
    expect(page.confirm()).toBe(true);

    page.location.href = search;
    page.window.emit('popstate');
    vi.advanceTimersByTime(200);
    expect(page.availability()).toMatchObject({ selectable: false, href: search });
    expect(page.selected()).toHaveLength(1);
  });

  it('при полной навигации ждёт setBrowse, не закрывая новый документ из Google', () => {
    const google = load({ href: 'https://www.google.com/search?q=video' });
    google.browse();
    expect(google.availability()?.selectable).toBe(false);

    const destination = load({ href: 'https://m.youtube.com/watch?v=opened' });
    vi.advanceTimersByTime(2500);
    expect(destination.availability()).toBeUndefined();
    expect(destination.confirm()).toBe(false);
    destination.browse(); // UI повторяет команду по hook-ready новой страницы.
    expect(destination.availability()?.selectable).toBe(true);
    expect(destination.selected()).toEqual([]);
    expect(destination.confirm()).toBe(true);
  });

  it('блокирует выбор во время кадрирования и PiP, возвращает доступность после выхода', () => {
    const page = load();
    page.browse();
    expect(page.availability()?.selectable).toBe(true);
    expect(page.hook.apply({ cmd: 'setWindow', on: true, x: 0, y: 0, w: 320, h: 240 })).toBe(true);
    expect(page.availability()?.selectable).toBe(false);
    expect(page.confirm()).toBe(false);
    expect(page.hook.apply({ cmd: 'setWindow', on: false })).toBe(true);
    expect(page.availability()?.selectable).toBe(true);
    expect(page.hook.setPip(true)).toBe(true);
    expect(page.availability()?.selectable).toBe(false);
    expect(page.confirm()).toBe(false);
    expect(page.hook.setPip(false)).toBe(true);
    expect(page.availability()?.selectable).toBe(true);
    expect(page.selected()).toEqual([]);
  });
});

describe('переход сайта в Android PiP', () => {
  function player() {
    return video({
      currentTime: 11,
      play: vi.fn(async function () {
        this.paused = false;
        this.emit('play');
        this.emit('playing');
      }),
      pause() {
        if (this.paused) return;
        this.paused = true;
        this.emit('pause');
      },
    });
  }

  it('продолжает тот же ролик и не рассылает паузу/повторный play', async () => {
    const clip = player();
    const page = load({ videos: [clip] });
    page.hook.preparePipPlayback();
    clip.pause();
    page.hook.setPip(true);
    page.window.__heliwatchPipPlayback.enter();
    // A resize can send a snapshot before the actual recovery call; it must not pause the room.
    clip.emit('resize');
    expect(page.messages.at(-1)).toMatchObject({ event: 'resize', playing: true });
    await vi.advanceTimersByTimeAsync(200);
    expect(clip.play).toHaveBeenCalledOnce();
    clip.pause();
    await vi.advanceTimersByTimeAsync(800);
    expect(clip.play).toHaveBeenCalledTimes(2);
    expect(clip.currentTime).toBe(11);
    expect(page.messages.filter(({ event }) => event === 'play' || event === 'pause')).toEqual([]);
    expect(page.messages.at(-1)).toMatchObject({ event: 'playing', playing: true });
  });

  it('восстанавливает паузу перехода даже сразу после команды воспроизведения', async () => {
    const clip = player();
    clip.paused = true;
    const page = load({ videos: [clip] });
    expect(page.hook.apply({ cmd: 'play' })).toBe(true);
    page.hook.preparePipPlayback();
    page.hook.setPip(true);
    page.window.__heliwatchPipPlayback.enter();
    clip.pause();
    await vi.advanceTimersByTimeAsync(200);
    expect(clip.play).toHaveBeenCalledTimes(2);
    expect(clip.paused).toBe(false);
    expect(page.messages.filter(({ event }) => event === 'play' || event === 'pause')).toEqual([]);
  });

  it('не отменяет команду паузы, полученную при входе в PiP', () => {
    const clip = player();
    const page = load({ videos: [clip] });
    page.hook.preparePipPlayback();
    clip.pause();
    expect(page.hook.apply({ cmd: 'pause' })).toBe(true);
    page.hook.setPip(true);
    page.window.__heliwatchPipPlayback.enter();
    expect(clip.paused).toBe(true);
    expect(clip.play).not.toHaveBeenCalled();
    expect(page.messages.at(-1)).toMatchObject({ event: 'remote-pause', playing: false });
  });
});

describe('native PiP window dimensions', () => {
  const frame = { cmd: 'setWindow', on: true, x: 0, y: 90, w: 400, h: 300 };

  it('refreshes the site PiP heuristic before resize listeners and avoids recurring pauses beyond recovery', () => {
    const clip = video();
    const pause = vi.fn();
    let sitePip = true;
    const page = load({
      videos: [clip],
      configureWindow(window) {
        window.outerWidth = 160;
        window.outerHeight = 90;
        window.addEventListener('resize', () => {
          sitePip = window.outerWidth * window.outerHeight / (window.screen.width * window.screen.height) < 0.33;
        });
      },
    });
    clip.addEventListener('timeupdate', () => { if (sitePip) pause(); });
    page.hook.apply(frame);
    page.hook.setPip(true);
    expect(sitePip).toBe(false);
    expect([page.window.outerWidth, page.window.outerHeight]).toEqual([400, 800]);
    expect([page.window.innerWidth, page.window.innerHeight]).toEqual([400, 800]);
    for (let i = 0; i < 40; i += 1) {
      vi.advanceTimersByTime(250);
      clip.emit('timeupdate');
    }
    expect(pause).not.toHaveBeenCalled();
    expect(page.window.__heliwatchPipPlayback.holdsPause(clip)).toBe(false);
    page.hook.setPip(false);
    expect(sitePip).toBe(true);
    expect([page.window.outerWidth, page.window.outerHeight]).toEqual([160, 90]);
  });

  it('preserves original accessors across repeated entry and follows screen and native geometry', () => {
    let nativeWidth = 160;
    let nativeHeight = 90;
    const widthDescriptor = { configurable: true, enumerable: false, get: () => nativeWidth };
    const heightDescriptor = { configurable: true, enumerable: true, get: () => nativeHeight };
    const page = load({ configureWindow(window) {
      Object.defineProperty(window, 'outerWidth', widthDescriptor);
      Object.defineProperty(window, 'outerHeight', heightDescriptor);
    } });
    page.hook.apply(frame);
    for (let i = 0; i < 3; i += 1) {
      page.hook.setPip(true);
      const getter = Object.getOwnPropertyDescriptor(page.window, 'outerWidth').get;
      page.hook.setPip(true);
      expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth').get).toBe(getter);
      nativeWidth = 1000;
      page.window.screen.height = 900;
      expect([page.window.outerWidth, page.window.outerHeight]).toEqual([1000, 900]);
      page.hook.setPip(false);
      expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth')).toEqual(widthDescriptor);
      expect(Object.getOwnPropertyDescriptor(page.window, 'outerHeight')).toEqual(heightDescriptor);
      nativeWidth = 170;
      nativeHeight = 95;
      expect([page.window.outerWidth, page.window.outerHeight]).toEqual([170, 95]);
    }
  });

  it('removes temporary own properties to restore inherited native accessors', () => {
    let width = 160;
    const page = load({ configureWindow(window) {
      delete window.outerWidth;
      delete window.outerHeight;
      const prototype = Object.create(Object.getPrototypeOf(window));
      Object.defineProperties(prototype, {
        outerWidth: { configurable: true, get: () => width },
        outerHeight: { configurable: true, get: () => 90 },
      });
      Object.setPrototypeOf(window, prototype);
    } });
    page.hook.apply(frame);
    page.hook.setPip(true);
    expect(page.window.outerWidth).toBe(400);
    page.hook.setPip(false);
    expect(Object.hasOwn(page.window, 'outerWidth')).toBe(false);
    expect(Object.hasOwn(page.window, 'outerHeight')).toBe(false);
    width = 180;
    expect(page.window.outerWidth).toBe(180);
  });

  it('leaves search and unframed pages untouched', () => {
    for (const search of [false, true]) {
      const page = load({ search });
      const original = Object.getOwnPropertyDescriptors(page.window);
      page.hook.setPip(true);
      expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth')).toEqual(original.outerWidth);
      if (search) {
        page.hook.apply(frame);
        expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth')).toEqual(original.outerWidth);
        expect(Object.getOwnPropertyDescriptor(page.window, 'outerHeight')).toEqual(original.outerHeight);
      }
    }
  });

  it('restores descriptors on frame clearing, browse entry and document teardown', () => {
    const page = load();
    const original = Object.getOwnPropertyDescriptors(page.window);
    const restored = () => {
      expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth')).toEqual(original.outerWidth);
      expect(Object.getOwnPropertyDescriptor(page.window, 'outerHeight')).toEqual(original.outerHeight);
    };
    page.hook.apply(frame);
    page.hook.setPip(true);
    page.hook.apply({ cmd: 'setWindow', on: false });
    restored();
    page.hook.apply(frame);
    page.browse();
    restored();
    page.browse(false);
    restored();
    page.hook.apply(frame);
    expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth').get).toBeTypeOf('function');
    page.window.emit('pagehide');
    restored();
    page.window.emit('resize'); // A late callback must not reinstall overrides after teardown.
    restored();
    page.window.emit('pageshow');
    expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth').get).toBeTypeOf('function');
    page.hook.setPip(false);
    restored();
  });

  it('rolls back the first override when another dimension is non-configurable', () => {
    const page = load({ configureWindow(window) {
      Object.defineProperty(window, 'outerHeight', { value: 90, configurable: false });
    } });
    const original = Object.getOwnPropertyDescriptors(page.window);
    page.hook.apply(frame);
    expect(page.hook.setPip(true)).toBe(true);
    expect(Object.getOwnPropertyDescriptor(page.window, 'outerWidth')).toEqual(original.outerWidth);
    expect(Object.getOwnPropertyDescriptor(page.window, 'outerHeight')).toEqual(original.outerHeight);
    expect(page.hook.setPip(false)).toBe(true);
  });
});

describe('кадрирование и звук через site-hook', () => {
  const frame = { cmd: 'setWindow', on: true, x: 20, y: 40, w: 200, h: 120, radius: 8 };

  it('оставляет чёрную подложку и обрезает поля только в полноэкранном режиме', () => {
    const clip = video();
    const page = load({ videos: [clip] });
    const root = page.document.documentElement;

    expect(page.hook.apply(frame)).toBe(true);
    const [style] = page.document.head.appendChild.mock.calls[0];
    expect(style.textContent).toContain('html.hw-framed{background:#000 !important;}');
    expect(style.textContent).toContain('object-fit:contain !important;');
    expect(root.classList.contains('hw-fill-crop')).toBe(false);

    expect(page.hook.apply({ ...frame, fullscreen: true })).toBe(true);
    expect(root.classList.contains('hw-fill-crop')).toBe(true);
    expect(style.textContent).toContain('html.hw-framed.hw-fill-crop video.hw-frame-video{object-fit:cover !important;}');

    expect(page.hook.apply(frame)).toBe(true);
    expect(root.classList.contains('hw-fill-crop')).toBe(false);
  });

  it('назначает класс кадра только активному видео и переносит его при замене', () => {
    const player = element();
    const main = video({ parentElement: player });
    const preview = video({ paused: true, rect: rect(0, 500, 200, 160) });
    const videos = [preview, main];
    const page = load({ videos });
    const framed = (clip) => clip.classList.contains('hw-frame-video');
    expect(page.hook.apply(frame)).toBe(true);
    expect([main, preview].filter(framed)).toEqual([main]);
    expect(player.classList.contains('hw-frame-plain')).toBe(true);

    const replacement = video();
    main.isConnected = false;
    videos.splice(1, 1, replacement);
    page.mutate({ type: 'childList', target: page.document.body, addedNodes: [replacement], removedNodes: [main] });
    vi.advanceTimersByTime(120);
    expect([main, preview, replacement].filter(framed)).toEqual([replacement]);
    expect(player.classList.contains('hw-frame-plain')).toBe(false);
    expect(page.hook.apply({ cmd: 'setWindow', on: false })).toBe(true);
    expect(framed(replacement)).toBe(false);
  });

  it('чинит весь путь предков при переносе обёртки, не привязывая видео заново', () => {
    const oldBranch = element();
    const nextBranch = element();
    const wrapper = element({ parentElement: oldBranch });
    const clip = video({ parentElement: wrapper });
    const page = load({ videos: [clip] });
    oldBranch.parentElement = nextBranch.parentElement = page.document.body;
    expect(page.hook.apply(frame)).toBe(true);
    expect(oldBranch.classList.contains('hw-frame-plain')).toBe(true);
    const found = () => page.messages.filter(({ event }) => event === 'found');
    const initial = found().length;

    wrapper.parentElement = nextBranch; // video.parentElement is unchanged.
    page.mutate({ type: 'childList', target: oldBranch });
    vi.advanceTimersByTime(40);
    expect(oldBranch.classList.contains('hw-frame-plain')).toBe(false);
    expect(nextBranch.classList.contains('hw-frame-plain')).toBe(true);
    expect(clip.parentElement).toBe(wrapper);
    expect(clip.classList.contains('hw-frame-video')).toBe(true);
    expect(found()).toHaveLength(initial);
    expect(clip.listeners.get('loadedmetadata')).toHaveLength(1);
  });

  it('восстанавливает классы и CSS после сброса, игнорирует посторонние мутации и отменяет работу при выходе', () => {
    const wrapper = element();
    const clip = video({ parentElement: wrapper });
    const page = load({ videos: [clip] });
    const root = page.document.documentElement;
    wrapper.parentElement = page.document.body;
    expect(page.hook.apply(frame)).toBe(true);
    const [style] = page.document.head.appendChild.mock.calls[0];
    const css = style.textContent;
    const baseline = vi.getTimerCount();
    page.mutate({ type: 'attributes', target: wrapper, attributeName: 'class' },
      { type: 'childList', target: wrapper });
    expect(vi.getTimerCount()).toBe(baseline);

    style.textContent = '';
    style.parentNode = style.parentElement = null;
    root.classList.remove('hw-framed');
    root.style.removeProperty('--hw-vx');
    root.style.setProperty('color', 'red');
    wrapper.classList.remove('hw-frame-plain');
    clip.classList.remove('hw-frame-video');
    const resetRecords = [
      { type: 'childList', target: page.document.head },
      { type: 'attributes', target: root, attributeName: 'style' },
      { type: 'attributes', target: clip, attributeName: 'class' },
    ];
    page.mutate(...resetRecords);
    page.mutate(...resetRecords);
    expect(vi.getTimerCount()).toBe(baseline + 1);
    vi.advanceTimersByTime(40);
    expect(style.parentNode).toBe(page.document.head);
    expect(style.textContent).toBe(css);
    expect(root.classList.contains('hw-framed')).toBe(true);
    expect(root.style.getPropertyValue('--hw-vx')).toBe('20px');
    expect(wrapper.classList.contains('hw-frame-plain')).toBe(true);
    expect(clip.classList.contains('hw-frame-video')).toBe(true);
    page.mutate(...resetRecords); // The same observer notifications from our own writes are inert.
    expect(vi.getTimerCount()).toBe(baseline);

    style.textContent = '';
    page.mutate({ type: 'childList', target: style });
    expect(vi.getTimerCount()).toBe(baseline + 1);
    vi.advanceTimersByTime(40);
    expect(style.textContent).toBe(css);

    root.classList.remove('hw-framed');
    page.mutate({ type: 'attributes', target: root, attributeName: 'class' });
    expect(vi.getTimerCount()).toBe(baseline + 1);
    expect(page.hook.apply({ cmd: 'setWindow', on: false })).toBe(true);
    vi.advanceTimersByTime(40);
    expect(vi.getTimerCount()).toBe(baseline);
    expect(root.classList.contains('hw-framed')).toBe(false);
    expect(root.style.getPropertyValue('--hw-vx')).toBe('');
    expect(root.style.getPropertyValue('color')).toBe('red');
    expect(clip.classList.contains('hw-frame-video')).toBe(false);
  });

  it('находит замену активного кадра в PiP без общего наблюдения за страницей', () => {
    const wrapper = element();
    const clip = video({ parentElement: wrapper });
    const videos = [clip];
    const page = load({ videos });
    wrapper.parentElement = page.document.body;
    expect(page.hook.setPip(true)).toBe(true);
    clip.isConnected = false;
    const replacement = video({ parentElement: wrapper });
    videos[0] = replacement;
    page.mutate({ type: 'childList', target: wrapper });
    vi.advanceTimersByTime(40);
    expect(clip.classList.contains('hw-frame-video')).toBe(false);
    expect(replacement.classList.contains('hw-frame-video')).toBe(true);
  });

  it('считает исходную рамку заново при движении и зуме, в PiP берёт весь visualViewport', () => {
    const viewport = Object.assign(new Target(), {
      offsetLeft: 12, offsetTop: 16, scale: 2, width: 240, height: 500,
    });
    const page = load({ viewport, dpr: 2 });
    const root = page.document.documentElement;
    const frameVars = () => Object.fromEntries(root.style.setProperty.mock.calls);
    expect(page.hook.apply({ ...frame, dpr: 4 })).toBe(true);
    expect(frameVars()).toEqual({
      '--hw-vx': '32px', '--hw-vy': '56px', '--hw-vw': '200px', '--hw-vh': '120px', '--hw-vr': '8px',
    });
    Object.assign(viewport, { offsetLeft: 20, offsetTop: 30 });
    viewport.emit('scroll');
    expect(frameVars()).toMatchObject({ '--hw-vx': '40px', '--hw-vy': '70px' });
    Object.assign(viewport, { scale: 4, width: 120, height: 250 });
    viewport.emit('resize');
    const zoomed = {
      '--hw-vx': '30px', '--hw-vy': '50px', '--hw-vw': '100px', '--hw-vh': '60px', '--hw-vr': '4px',
    };
    expect(frameVars()).toEqual(zoomed);
    expect(page.hook.setPip(true)).toBe(true);
    expect(frameVars()).toEqual({
      '--hw-vx': '20px', '--hw-vy': '30px', '--hw-vw': '120px', '--hw-vh': '250px', '--hw-vr': '0px',
    });
    expect(root.classList.contains('hw-pip')).toBe(true);
    expect(page.hook.setPip(false)).toBe(true);
    expect(frameVars()).toEqual(zoomed);
    expect(root.classList.contains('hw-pip')).toBe(false);
  });

  it('запоминает громкость без видео, не включает звук превью и снимает mute после attach в рамке', () => {
    const videos = [];
    const page = load({ videos });
    expect(page.browse()).toBe(true);
    expect(page.hook.apply({ cmd: 'setVolume', volume: 0.35 })).toBe(true);
    const preview = video({ muted: true });
    videos.push(preview);
    page.hook.probe();
    preview.emit('playing');
    preview.emit('volumechange');
    expect(preview.muted).toBe(true);
    expect(preview.volume).toBe(1);

    videos.pop();
    page.hook.probe();
    expect(page.browse(false)).toBe(true);
    expect(page.hook.apply(frame)).toBe(true);
    const main = video({ muted: true, volume: 0 });
    videos.push(main);
    page.hook.probe();
    expect(main.muted).toBe(false);
    expect(main.volume).toBe(0.35);
    main.muted = true;
    main.emit('volumechange');
    expect(main.muted).toBe(false);
  });
});
