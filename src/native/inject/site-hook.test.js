import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pipSource from './pip-playback.js?raw';
import source from './site-hook.js?raw';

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
  return Object.assign(new Target(), {
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
      toggle: (name, on) => on ? classes.add(name) : classes.delete(name),
    },
    style: { setProperty: vi.fn(), removeProperty: vi.fn() },
    appendChild: vi.fn(),
  }, properties);
}

function rect(left, top, width, height) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

function video(properties = {}) {
  return element({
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
function load({ href = 'https://m.youtube.com/watch?v=clip', videos = [video()], viewport, dpr, search = false } = {}) {
  const messages = [];
  const location = new URL(href);
  const document = Object.assign(new Target(), {
    readyState: 'complete',
    title: 'Видео',
    documentElement: element(),
    body: element(),
    head: element(),
    querySelectorAll: (selector) => selector === 'video' || selector === 'video,audio' ? videos : [],
    createElement: () => element({ getContext: () => null }),
  });
  const window = Object.assign(new Target(), {
    innerWidth: 400,
    innerHeight: 800,
    __heliwatchSearch: search,
    visualViewport: viewport,
    devicePixelRatio: dpr,
    getComputedStyle: (node) => ({ opacity: '1', visibility: 'visible', ...node.computedStyle }),
    HeliNative: { post: (json) => messages.push(JSON.parse(json)) },
    setTimeout,
    clearTimeout,
  });
  runInNewContext(`${pipSource}\n${source}`, {
    document,
    window,
    location,
    Date,
    setTimeout,
    clearTimeout,
    setInterval,
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  const hook = window.__heliwatch;
  return {
    document,
    window,
    location,
    hook,
    messages,
    browse: (on = true) => hook.apply({ cmd: 'setBrowse', on }),
    confirm: (expectedHref = location.href) => hook.apply({ cmd: 'confirmSelection', href: expectedHref }),
    availability: () => messages.filter((message) => message.t === 'selection').at(-1),
    selected: () => messages.filter((message) => message.t === 'video' && message.event === 'selected'),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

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
    page.document.emit('loadedmetadata');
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

describe('кадрирование и звук через site-hook', () => {
  const frame = { cmd: 'setWindow', on: true, x: 20, y: 40, w: 200, h: 120, radius: 8 };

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
    page.hook.probe();
    expect([main, preview, replacement].filter(framed)).toEqual([replacement]);
    expect(player.classList.contains('hw-frame-plain')).toBe(false);
    expect(page.hook.apply({ cmd: 'setWindow', on: false })).toBe(true);
    expect(framed(replacement)).toBe(false);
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
