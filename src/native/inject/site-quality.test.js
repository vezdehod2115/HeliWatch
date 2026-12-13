import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import pipSource from './pip-playback.js?raw';
import qualitySource from './site-quality.js?raw';
import hookSource from './site-hook.js?raw';

function element() {
  const listeners = new Map();
  const classes = new Set();
  return {
    addEventListener(type, listener) { listeners.set(type, listener); },
    removeEventListener(type) { listeners.delete(type); },
    emit(type) { listeners.get(type)?.({ type }); },
    classList: { add: classes.add.bind(classes), remove: classes.delete.bind(classes), contains: classes.has.bind(classes) },
    style: { getPropertyValue() { return ''; }, setProperty() {}, removeProperty() {} },
    appendChild() {},
  };
}

function clip(extra = {}) {
  return Object.assign(element(), {
    currentSrc: 'blob:https://m.youtube.com/movie',
    currentTime: 125.5,
    duration: 300,
    readyState: 4,
    isConnected: true,
    paused: false,
    muted: false,
    volume: 1,
    playbackRate: 1.25,
    videoWidth: 640,
    videoHeight: 360,
    load: vi.fn(),
    play: vi.fn(),
    pause: vi.fn(),
    getBoundingClientRect: () => ({ width: 408, height: 230 }),
  }, extra);
}

function load({ video = clip(), search = false, href = 'https://m.youtube.com/watch?v=a', player, hls, jwplayer, exposed } = {}) {
  const location = new URL(href);
  const messages = [];
  const findPlayer = vi.fn(() => player);
  const document = Object.assign(element(), {
    readyState: 'complete',
    title: 'Видео',
    head: element(),
    body: element(),
    documentElement: element(),
    querySelectorAll: (selector) => selector === 'video' ? [video] : [],
    getElementById: (id) => id === 'movie_player' ? findPlayer() : undefined,
    createElement: () => ({ getContext: () => null }),
  });
  const window = Object.assign(element(), {
    __heliwatchSearch: search,
    hls,
    jwplayer,
    player: exposed,
    innerWidth: 408,
    innerHeight: 800,
    HeliNative: { post: (json) => messages.push(JSON.parse(json)) },
    setTimeout,
    clearTimeout,
  });
  runInNewContext(`${pipSource}\n${qualitySource}\n${hookSource}`, {
    document, window, location, Date, setInterval, clearInterval, setTimeout, clearTimeout,
  });
  const hook = window.__heliwatch;
  if (!search) hook.apply({ cmd: 'setWindow', on: true, x: 5, y: 40, w: 400, h: 230 });
  return {
    location, messages, window, hook, findPlayer, video,
    probe: (sessionId = 1, page = location.href) => hook.apply({ cmd: 'probeQuality', sessionId, href: page }),
    select: (id, requestId = 2, sessionId = 1) => hook.apply({ cmd: 'setQuality', sessionId, requestId, id }),
    close: (sessionId = 1) => hook.apply({ cmd: 'closeQuality', sessionId }),
    last: () => messages.filter((message) => message.t === 'quality').at(-1),
    result: () => messages.filter((message) => message.t === 'quality' && message.result).at(-1)?.result,
  };
}

function youtube(video, levels = ['medium', 'hd1080', 'hd720', 'auto', 'hd1080', 'unknown']) {
  return Object.assign(element(), {
    contains: (target) => target === video,
    getAvailableQualityLevels: vi.fn(() => levels),
    getPlaybackQuality: vi.fn(() => 'medium'),
    getVideoData: () => ({ video_id: 'a' }),
    setPlaybackQualityRange: vi.fn(),
    setPlaybackQuality: vi.fn(),
  });
}

class HlsStub {
  levels = [
    { width: 640, height: 360, bitrate: 500000 },
    { width: 1920, height: 1080, bitrate: 3000000 },
  ];
  currentLevel = 0;
  manualLevel = -1;
  levelsSet = [];
  constructor(video) { this.media = video; }
  get autoLevelEnabled() { return this.manualLevel === -1; }
  get loadLevel() { return this.currentLevel; }
  set loadLevel(level) {
    this.levelsSet.push(level);
    this.manualLevel = level;
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('качество через реальный page-hook', () => {
  function vkPage({ noop = false, competing = false } = {}) {
    const video = clip({ currentSrc: 'blob:https://vkvideo.ru/clip' });
    let stage = 0;
    let selected = 'auto';
    const settings = { disabled: false, click: vi.fn(() => { stage = stage ? 0 : 1; }) };
    const summary = { click: vi.fn(() => { stage = 2; }) };
    const more = { click: vi.fn(() => { stage = 3; }) };
    const items = ['auto', '720p', '480p'].map(value => ({
      getAttribute: name => name === 'data-value' ? value : null,
      querySelector: () => selected === value ? {} : null,
      click: vi.fn(() => {
        if (!noop) selected = value;
        stage = 0;
      }),
    }));
    const root = {
      host: { isConnected: true },
      contains: node => node === video || items.includes(node),
      querySelector: selector => {
        if (selector.includes('settings-btn')) return settings;
        if (selector.includes('quality-settings')) return stage ? summary : null;
        if (selector.includes('quality-other-settings')) return stage === 2 ? more : null;
        return null;
      },
      querySelectorAll: selector => selector === 'video' ? [video, clip({ readyState: competing ? 4 : 0 })] : stage === 3 ? items : [],
    };
    video.getRootNode = () => root;
    // Use the quality factory directly: hook shadow discovery has its own tests.
    const scope = { video, source: video.currentSrc, href: 'https://vkvideo.ru/video-1_2', host: 'vkvideo.ru' };
    const window = {};
    const messages = [];
    runInNewContext(qualitySource, { window, document: {}, Date, setTimeout, clearTimeout });
    const controller = window.__heliwatchSiteQuality(() => scope, m => messages.push(m));
    return { root, scope, settings, items, video, messages,
      probe: () => controller.apply({ cmd: 'probeQuality', sessionId: 1, href: scope.href }),
      select: id => controller.apply({ cmd: 'setQuality', sessionId: 1, requestId: 2, id }),
      close: () => controller.apply({ cmd: 'closeQuality', sessionId: 1 }),
      last: () => messages.at(-1),
    };
  }

  it('читает настоящее меню VK после асинхронного открытия и подтверждает выбор без подмены URL', () => {
    const page = vkPage();
    page.probe();
    expect(page.messages).toEqual([]);
    vi.advanceTimersByTime(650);
    expect(page.last()).toMatchObject({ status: 'ready', provider: 'vk', selected: 'auto' });
    expect(page.last().options.map(o => o.id)).toEqual(['auto', '720p', '480p']);
    expect(page.select('480p')).toBe(true);
    vi.advanceTimersByTime(650);
    expect(page.messages.find(m => m.result)).toMatchObject({ selected: '480p', result: { outcome: 'selected' } });
    expect(page.video.currentSrc).toBe('blob:https://vkvideo.ru/clip');
    expect(page.video.play).not.toHaveBeenCalled();
    expect(page.video.pause).not.toHaveBeenCalled();
    page.close();
    expect(page.settings.click).toHaveBeenCalledTimes(3);
  });

  it('не подтверждает no-op VK и не управляет неоднозначным shadow-плеером', () => {
    const page = vkPage({ noop: true });
    page.probe();
    vi.advanceTimersByTime(650);
    page.select('720p');
    vi.advanceTimersByTime(3600);
    expect(page.messages.find(m => m.result)?.result.outcome).toBe('unconfirmed');
    const competing = vkPage({ competing: true });
    competing.probe();
    expect(competing.last().status).toBe('unsupported');
    expect(competing.settings.click).not.toHaveBeenCalled();
    page.root.host.isConnected = false;
    vi.advanceTimersByTime(800);
    expect(page.last().status).toBe('unsupported');
  });

  it('читает RuTube в контейнере выбранного video, проверяет пункт и закрывает своё меню', () => {
    const video = clip();
    let opened = false;
    let inQuality = false;
    let selected = 'auto';
    const settings = { getAttribute: () => String(opened), click: vi.fn(() => { opened = true; }) };
    const quality = { click: () => { inQuality = true; } };
    const close = { click: vi.fn(() => { opened = false; }) };
    const items = ['auto', '1080p', '720p'].map(id => ({
      getAttribute: name => name === 'aria-label' ? `${id === 'auto' ? 'Автоматически' : id} + ${selected === id ? 'Выбрано' : 'Выбрать'}` : null,
      click: vi.fn(() => { selected = id; opened = false; inQuality = false; }),
    }));
    const panel = {
      querySelector: selector => selector.includes('qualityButton"') && !inQuality ? quality : selector.includes('menu-header-close') ? close : null,
      querySelectorAll: () => inQuality ? items : [],
    };
    const root = {
      contains: node => node === video || items.includes(node),
      querySelectorAll: () => [video],
      querySelector: selector => selector.includes('settingsButton') ? settings : selector === '#raichuSettingsPanel' && opened ? panel : selector.includes('menu-header-close') ? close : null,
    };
    video.closest = () => root;
    const page = load({ href: 'https://rutube.ru/video/123/', video });
    page.probe();
    vi.advanceTimersByTime(450);
    expect(page.last()).toMatchObject({ status: 'ready', provider: 'rutube', selected: 'auto' });
    expect(page.select('720p')).toBe(true);
    vi.advanceTimersByTime(450);
    expect(page.result()).toMatchObject({ outcome: 'selected' });
    page.close();
    expect(close.click).toHaveBeenCalledOnce();
    expect(video.currentTime).toBe(125.5);
    expect(video.play).not.toHaveBeenCalled();
  });

  it('читает HLS из открытого Playerjs API и сохраняет привязку к выбранному video', () => {
    const video = clip();
    const hls = new HlsStub(video);
    const api = vi.fn((name) => name === 'hls' ? hls : undefined);
    const page = load({ href: 'https://player.example/', video, exposed: { api } });
    page.probe();
    expect(page.last()).toMatchObject({ status: 'ready', provider: 'hls' });
    expect(api).toHaveBeenCalledWith('hls');
    page.select(page.last().options[1].id);
    expect(hls.manualLevel).toBe(1);
    hls.media = clip();
    vi.advanceTimersByTime(800);
    expect(page.last().status).toBe('unsupported');
  });

  it('использует зарегистрированный JW Player, подтверждает режим и исключает рекламу/другой контейнер', () => {
    const video = clip();
    const container = { id: 'jw-main', querySelectorAll: () => [video] };
    video.closest = vi.fn(() => container);
    let selected = 0;
    const player = {
      getContainer: () => container,
      getQualityLevels: () => [{ label: 'Auto' }, { label: 'HD', height: 1080 }, { label: '720p' }],
      getCurrentQuality: () => selected,
      getVisualQuality: () => ({ level: { index: 2 } }),
      getAdState: vi.fn(() => ''),
      setCurrentQuality: vi.fn((index) => { selected = index; }),
    };
    const registry = vi.fn(() => player);
    const page = load({ href: 'https://player.example/', video, jwplayer: registry });
    page.probe();
    expect(registry).toHaveBeenCalledWith('jw-main');
    expect(page.last()).toMatchObject({ provider: 'jwplayer', current: 'jw:2:720', selected: 'auto' });
    expect(page.select('jw:1:1080')).toBe(true);
    expect(player.setCurrentQuality).toHaveBeenCalledWith(1);
    expect(page.result()).toEqual({ requestId: 2, outcome: 'selected' });
    player.getAdState.mockReturnValue('playing');
    vi.advanceTimersByTime(800);
    expect(page.last().status).toBe('unsupported');
    player.getAdState.mockReturnValue('');
    player.getContainer = () => ({});
    vi.advanceTimersByTime(800);
    expect(page.last().status).toBe('unsupported');
    for (const method of ['load', 'play', 'pause']) expect(video[method]).not.toHaveBeenCalled();
  });
  it('использует #movie_player в YouTube Mobile, ждёт показания API и не трогает кадр, звук или время', () => {
    const video = clip();
    const player = youtube(video);
    let actual = 'medium';
    player.getPlaybackQuality.mockImplementation(() => actual);
    player.setPlaybackQualityRange.mockImplementation((id) => {
      for (const type of ['pause', 'seeked', 'ratechange', 'play']) video.emit(type);
      setTimeout(() => { actual = id; }, 300);
    });
    const page = load({ video, player });
    expect(page.findPlayer).not.toHaveBeenCalled();
    expect(page.probe()).toBe(true);
    expect(page.last()).toMatchObject({
      t: 'quality', v: 1, provider: 'youtube', status: 'ready', current: 'medium', selected: null,
    });
    expect(page.last().options.map(({ label }) => label)).toEqual(['Авто', '1080p', '720p', '360p']);
    expect(page.select('hd1080')).toBe(true);
    expect(player.setPlaybackQualityRange).toHaveBeenCalledWith('hd1080', 'hd1080');
    expect(player.setPlaybackQuality).not.toHaveBeenCalled();
    expect(page.last().current).toBe('medium');
    expect(page.result()).toBeUndefined();
    vi.advanceTimersByTime(400);
    expect(page.last()).toMatchObject({ current: 'hd1080', selected: null, result: { requestId: 2, outcome: 'playing' } });
    expect(page.messages.filter(({ event }) => ['play', 'pause', 'seeked', 'ratechange'].includes(event))).toEqual([]);

    expect(page.select('auto', 3)).toBe(true);
    expect(player.setPlaybackQualityRange).toHaveBeenLastCalledWith('auto', 'auto');
    vi.advanceTimersByTime(400);
    expect(page.last()).toMatchObject({ current: null, selected: 'auto', result: { requestId: 3, outcome: 'selected' } });
    expect(video).toMatchObject({ currentTime: 125.5, currentSrc: 'blob:https://m.youtube.com/movie', paused: false, playbackRate: 1.25 });
    for (const method of ['load', 'play', 'pause']) expect(video[method]).not.toHaveBeenCalled();
    expect(video.classList.contains('hw-frame-video')).toBe(true);
    vi.advanceTimersByTime(3500);
    video.emit('seeked');
    expect(page.messages.at(-1)).toMatchObject({ t: 'video', event: 'seeked', time: 125.5 });
  });

  it('не выдаёт no-op или неизменившееся разрешение за переключённый режим', () => {
    const video = clip();
    const player = youtube(video);
    const page = load({ video, player });
    page.probe();
    expect(page.select('hd1080')).toBe(true);
    vi.advanceTimersByTime(3550);
    expect(page.result()).toEqual({ requestId: 2, outcome: 'unconfirmed' });
    expect(page.last()).toMatchObject({ current: 'medium', selected: null });
    expect(page.select('medium', 3)).toBe(true);
    vi.advanceTimersByTime(3550);
    expect(page.result()).toEqual({ requestId: 3, outcome: 'unconfirmed' });
    expect(page.select('auto', 4)).toBe(true);
    vi.advanceTimersByTime(3550);
    expect(page.result()).toEqual({ requestId: 4, outcome: 'unconfirmed' });
  });

  it('показывает только реальные режимы и честно сообщает об ошибке setter', () => {
    const video = clip();
    const player = youtube(video, []);
    player.getAvailableQualityData = () => [
      { quality: 'large', isPlayable: true },
      { quality: 'hd1080', isPlayable: true },
      { quality: 'hd2160', isPlayable: false },
      { quality: 'hd1440', isPlayable: true, paygatedQualityDetails: {} },
    ];
    delete player.setPlaybackQualityRange;
    player.setPlaybackQuality.mockImplementation(() => { throw Error('unavailable'); });
    const page = load({ video, player });
    page.probe();
    expect(page.last().options.map(({ id }) => id)).toEqual(['hd1080', 'large']);
    expect(page.select('auto')).toBe(false);
    expect(player.setPlaybackQuality).not.toHaveBeenCalled();
    expect(page.select('large', 3)).toBe(false);
    expect(player.setPlaybackQuality).toHaveBeenCalledWith('large');
    expect(page.result()).toEqual({ requestId: 3, outcome: 'rejected' });
    expect(page.messages.some((message) => message.t === 'note')).toBe(false);
  });

  it('не подтверждает асинхронный отказ, даже если в это время изменилось текущее качество', async () => {
    const video = clip();
    const player = youtube(video);
    player.setPlaybackQualityRange.mockImplementation(() => {
      player.getPlaybackQuality.mockReturnValue('hd1080');
      return Promise.reject(new Error('denied'));
    });
    const page = load({ video, player });
    page.probe();
    expect(page.select('hd1080')).toBe(true);
    expect(page.result()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(page.last()).toMatchObject({ current: 'hd1080', selected: null, result: { outcome: 'rejected' } });
  });

  it('не трогает отдельный #movie_player и не предлагает настройки для фиксированного файла', () => {
    const wrongPlayer = youtube(clip());
    const youtubePage = load({ video: clip(), player: wrongPlayer });
    youtubePage.probe();
    expect(youtubePage.last()).toMatchObject({ provider: 'youtube', status: 'unsupported', options: [] });
    expect(wrongPlayer.getAvailableQualityLevels).not.toHaveBeenCalled();
    expect(wrongPlayer.setPlaybackQualityRange).not.toHaveBeenCalled();

    const mp4 = 'https://example.com/movie.mp4';
    const filePage = load({ href: mp4, video: clip({ currentSrc: mp4, videoHeight: 1080 }) });
    filePage.probe();
    expect(filePage.last()).toMatchObject({ provider: null, status: 'unsupported', options: [], current: null });
    expect(filePage.select('hd1080')).toBe(false);
  });

  it('меняет только loadLevel привязанного hls.js, отделяя настройку от текущего сегмента', () => {
    const video = clip();
    const hls = new HlsStub(video);
    const page = load({ href: 'https://example.com/watch/stream', video, hls });
    page.probe();
    const snapshot = page.last();
    const [auto, hd, sd] = snapshot.options;
    expect([auto.label, hd.label, sd.label]).toEqual(['Авто', '1080p', '360p']);
    expect(snapshot).toMatchObject({ provider: 'hls', status: 'ready', selected: 'auto', current: sd.id });
    expect(page.select(hd.id)).toBe(true);
    expect(hls.levelsSet).toEqual([1]);
    expect(page.last()).toMatchObject({ selected: hd.id, current: sd.id, result: { outcome: 'selected' } });
    hls.currentLevel = 1;
    vi.advanceTimersByTime(750);
    expect(page.last()).toMatchObject({ selected: hd.id, current: hd.id });
    expect(page.select('auto', 3)).toBe(true);
    expect(hls.levelsSet).toEqual([1, -1]);
    expect(page.last()).toMatchObject({ selected: 'auto', current: hd.id });
    expect(video.currentTime).toBe(125.5);
    expect(video.load).not.toHaveBeenCalled();
  });

  it('отклоняет устаревший вариант при изменении HLS-списка и не управляет чужим видео', () => {
    const video = clip();
    const wrong = new HlsStub(clip());
    const hls = new HlsStub(video);
    video.hls = hls;
    const page = load({ href: 'https://example.com/watch', video, hls: wrong });
    page.probe();
    const previousHd = page.last().options[1].id;
    hls.levels.reverse();
    expect(page.select(previousHd)).toBe(false);
    expect(hls.levelsSet).toEqual([]);
    expect(wrong.levelsSet).toEqual([]);
    expect(page.result()).toEqual({ requestId: 2, outcome: 'rejected' });
    hls.levels.pop();
    vi.advanceTimersByTime(750);
    expect(page.last()).toMatchObject({ status: 'unsupported', options: [] });
  });

  it('отбрасывает запрос при SPA-переходе и видео с другим source на той же странице', () => {
    const video = clip();
    const player = youtube(video);
    const page = load({ video, player });
    page.probe();
    page.location.search = '?v=b';
    expect(page.select('hd1080')).toBe(false);
    expect(page.last()).toMatchObject({ status: 'stale', options: [] });
    expect(player.setPlaybackQualityRange).not.toHaveBeenCalled();

    expect(page.probe(4, 'https://m.youtube.com/watch?v=a')).toBe(false);
    expect(page.probe(5)).toBe(true);
    expect(page.select('hd1080', 6)).toBe(false); // The old dialog is dismissed by the probe.
    video.currentSrc = 'blob:https://m.youtube.com/replacement';
    expect(page.select('hd1080', 7, 5)).toBe(false);
    expect(page.last()).toMatchObject({ sessionId: 5, status: 'stale' });
    expect(player.setPlaybackQualityRange).not.toHaveBeenCalled();
  });

  it('не применяет старый пункт после смены ролика в том же YouTube-плеере', () => {
    const video = clip();
    const player = youtube(video);
    const page = load({ video, player });
    page.probe();
    player.getVideoData = () => ({ video_id: 'b' });
    vi.advanceTimersByTime(800);
    expect(page.last()).toMatchObject({ status: 'stale', options: [] });
    expect(page.select('hd1080')).toBe(false);
    expect(player.setPlaybackQualityRange).not.toHaveBeenCalled();
  });

  it('не запрашивает и не меняет качество в WebView поиска или PiP', () => {
    const video = clip();
    const player = youtube(video);
    const search = load({ video, player, search: true });
    expect(search.probe()).toBe(false);
    expect(search.select('hd1080')).toBe(false);
    expect(search.last()).toBeUndefined();
    expect(search.findPlayer).not.toHaveBeenCalled();

    const page = load({ video, player });
    page.probe();
    page.findPlayer.mockClear();
    page.hook.setPip(true);
    expect(page.select('hd1080')).toBe(false);
    vi.advanceTimersByTime(2500);
    expect(page.findPlayer).not.toHaveBeenCalled();
    expect(page.last()).toMatchObject({ status: 'stale', options: [] });
    expect(player.setPlaybackQualityRange).not.toHaveBeenCalled();
    page.hook.setPip(false);
    expect(page.probe(4)).toBe(true);
    expect(page.close(4)).toBe(true);
    page.findPlayer.mockClear();
    vi.advanceTimersByTime(1800);
    expect(page.findPlayer).not.toHaveBeenCalled();
  });

  it('получает hls.js у встроенного Allplay, только если экземпляр привязан к выбранному видео', () => {
    const video = clip();
    const hls = new HlsStub(video);
    video.allplay = { media: video, hls };
    const page = load({ href: 'https://player.example/embed', video });
    page.probe();
    expect(page.last()).toMatchObject({ status: 'ready', provider: 'hls' });
    expect(page.select(page.last().options[1].id)).toBe(true);
    expect(hls.levelsSet).toEqual([1]);
    hls.media = clip();
    vi.advanceTimersByTime(800);
    expect(page.last()).toMatchObject({ status: 'unsupported' });
  });

  it('меняет качество Allplay через API плеера и не выдаёт конфигурацию по умолчанию за доступные потоки', () => {
    const video = clip();
    let selected = 360;
    const player = { media: video, options: { quality: [360, 720, 1080, 720] } };
    Object.defineProperty(player, 'quality', { set(value) { video.quality = value; } });
    video.allplay = player;
    const page = load({ href: 'https://player.example/embed', video });
    page.probe();
    expect(page.last()).toMatchObject({ status: 'unsupported' });
    Object.defineProperty(video, 'quality', { get: () => selected, set(value) { selected = value; } });
    vi.advanceTimersByTime(800);
    expect(page.last()).toMatchObject({ status: 'ready', provider: 'allplay', current: 'height:360', selected: 'height:360' });
    expect(page.last().options.map(({ label }) => label)).toEqual(['1080p', '720p', '360p']);
    expect(page.select('height:720')).toBe(true);
    expect(selected).toBe(720);
    expect(page.result()).toEqual({ requestId: 2, outcome: 'selected' });
    expect(video.currentTime).toBe(125.5);
    for (const method of ['load', 'play', 'pause']) expect(video[method]).not.toHaveBeenCalled();
  });

  it('получает и меняет качество после переноса YouTube из поиска в комнату без перезагрузки', () => {
    const video = clip();
    const player = youtube(video);
    const page = load({ video, player, search: true });
    expect(page.probe()).toBe(false);
    expect(page.last()).toBeUndefined();
    expect(page.hook.apply({ cmd: 'adoptPlayback', document: 42, player: [] })).toBe(true);
    page.hook.apply({ cmd: 'setWindow', on: true, x: 5, y: 40, w: 400, h: 230 });
    expect(page.probe()).toBe(true);
    expect(page.last()).toMatchObject({ document: 42, status: 'ready', provider: 'youtube' });
    expect(page.last().options.map(({ id }) => id)).toContain('hd720');
    expect(page.select('hd720')).toBe(true);
    expect(player.setPlaybackQualityRange).toHaveBeenCalledWith('hd720', 'hd720');
    player.getPlaybackQuality.mockReturnValue('hd720');
    vi.advanceTimersByTime(400);
    expect(page.last()).toMatchObject({ current: 'hd720', result: { outcome: 'playing' } });
  });

  it.each([false, true])('finds live Allplay through window.player after source assignment removes the media attachment (stale attachment: %s)', (stale) => {
    const video = clip();
    let quality = 360;
    const source = { quality: { 360: 'https://cdn.example/sd.m3u8', 720: 'https://cdn.example/hd.m3u8' } };
    const player = { media: video, isHls: true, currentSource: source, options: { quality: [1080, 720, 360] } };
    Object.defineProperty(video, 'quality', { get: () => quality, set: value => { quality = value; } });
    const set = vi.fn(value => { video.quality = value; video.currentSrc = 'blob:https://player.example/changed'; });
    Object.defineProperty(player, 'quality', { set });
    if (stale) video.allplay = { media: clip(), options: player.options };
    const page = load({ href: 'https://player.example/embed', video, exposed: player, search: true });
    expect(page.probe()).toBe(false);
    page.hook.apply({ cmd: 'adoptPlayback', document: 42, player: [] });
    page.hook.apply({ cmd: 'setWindow', on: true, x: 5, y: 40, w: 400, h: 230 });
    expect(page.probe()).toBe(true);
    expect(page.last()).toMatchObject({ document: 42, status: 'ready', provider: 'allplay', selected: 'height:360' });
    expect(page.last().options.map(({ label }) => label)).toEqual(['720p', '360p']);
    expect(page.select('height:720')).toBe(true);
    expect(set).toHaveBeenCalledWith(720);
    expect(page.result()).toEqual({ requestId: 2, outcome: 'selected' });
    vi.advanceTimersByTime(800);
    expect(page.last().status).toBe('ready');
    expect(page.select('height:1080', 3)).toBe(false);
    expect(set).toHaveBeenCalledOnce();
    player.media = clip();
    vi.advanceTimersByTime(800);
    expect(page.last().status).toBe('unsupported');
    expect(page.select('height:360', 4)).toBe(false);
    expect(set).toHaveBeenCalledOnce();
  });

  it('keeps Allplay quality and echo suppression across a manifest blob replacement, but stops on another episode', () => {
    const video = clip();
    let quality = 360;
    const source = { quality: { 360: 'https://cdn.example/sd.m3u8', 720: 'https://cdn.example/hd.m3u8' } };
    const player = { media: video, isHls: true, currentSource: source, options: { quality: [1080, 720, 360] }, hls: new HlsStub(video) };
    Object.defineProperty(video, 'quality', { get: () => quality, set: value => { quality = value; } });
    Object.defineProperty(player, 'quality', { set(value) {
      video.quality = value;
      video.currentSrc = 'blob:https://player.example/new-media-source';
      for (const type of ['pause', 'seeked', 'ratechange', 'playing']) video.emit(type);
    } });
    video.allplay = player;
    const page = load({ href: 'https://player.example/embed', video });
    page.probe();
    expect(page.last()).toMatchObject({ provider: 'allplay', selected: 'height:360' });
    expect(page.last().options.map(({ label }) => label)).toEqual(['720p', '360p']);
    page.messages.length = 0;
    expect(page.select('height:720')).toBe(true);
    expect(page.result()).toEqual({ requestId: 2, outcome: 'selected' });
    expect(page.messages.filter(({ t, event }) => t === 'video' && ['play', 'pause', 'seeked', 'ratechange'].includes(event))).toEqual([]);
    vi.advanceTimersByTime(1600);
    expect(page.last()).toMatchObject({ status: 'ready', selected: 'height:720' });
    expect(page.select('height:360', 3)).toBe(true);
    expect(quality).toBe(360);
    player.currentSource = { quality: source.quality };
    vi.advanceTimersByTime(800);
    expect(page.last()).toMatchObject({ status: 'stale', options: [] });
    for (const method of ['load', 'play', 'pause']) expect(video[method]).not.toHaveBeenCalled();
  });
});
