/*
 * site-hook.js — код, который выполняется внутри WebView сайта.
 *
 * Задача этапа 1: найти <video>, сообщить о нём в React и уметь выполнить
 * play/pause/seek по команде из React. Никакого доступа к Tauri API здесь нет:
 * только window.HeliNative.post(String) с лимитами на стороне Kotlin.
 *
 * Файл собирается Vite через ?raw и один раз передаётся в Kotlin строкой
 * (команда site_init). Инжект идемпотентен: повторный запуск ничего не делает.
 */
(function () {
  'use strict';

  if (window.__heliwatch) {
    return;
  }

  var VERSION = 1;
  var hookDocument = window.__heliwatchDocument;
  var searchPage = window.__heliwatchSearch === true;
  var pipPlayback = window.__heliwatchPipPlayback;
  var REMOTE_GUARD_MS = 800;
  var VK_RESUME_RETRY_MS = 180;
  var SEEK_ACK_TOLERANCE_SEC = 0.25;
  var TIME_UPDATE_MS = 1000;
  var SELECTION_SCAN_MS = 120;
  var RECONCILE_MS = 1500;
  var SHADOW_FALLBACK_MS = 2500;
  var SHADOW_RECHECK_MS = 10000;
  var AGE_CHECK_MS = 10000;
  var AGE_GATE_SELECTOR = 'ytd-consent-bump-v2-lightbox, ytd-player-error-message-renderer, ' +
    'tp-yt-paper-dialog, [class*="age-gate"], [id*="age-gate"], ' +
    '[class*="age-verification"], [class*="agecheck"]';
  var FRAME_REPAIR_MS = 32;
  var FRAME_PROPERTIES = ['--hw-vx', '--hw-vy', '--hw-vw', '--hw-vh', '--hw-vr'];
  var MIN_SELECTION_AREA = 0.16;
  var lastHref = location.href;
  var searchResultStyle = null;
  var mediaRoots = [document];
  var videos = null;
  var shadowHooked = false;
  var scanTimer = null;
  var reconcileTimer = null;
  var shadowFallbackAt = 0;
  var searchLinksDirty = true;
  var shadowFrameStyles = [];

  function composedParent(node) {
    if (node.parentElement) return node.parentElement;
    var root = node.getRootNode && node.getRootNode();
    return root && root.host || null;
  }

  function queryMedia(selector) {
    var result = [];
    mediaRoots.forEach(function (root) {
      result = result.concat(Array.prototype.slice.call(root.querySelectorAll(selector)));
    });
    return result;
  }

  function knownVideos() {
    if (!videos) videos = queryMedia('video');
    return videos;
  }

  function watchShadow(root) {
    if (mediaRoots.indexOf(root) !== -1) return false;
    mediaRoots.push(root);
    videos = null;
    if (state.observer) state.observer.observe(root, { childList: true, subtree: true });
    shadowMediaListeners(root, true);
    discoverShadows(root);
    return true;
  }

  function inspectMediaNode(node) {
    var shadow = node.shadowRoot;
    return !!(shadow && watchShadow(shadow)) || node.tagName === 'VIDEO' || node.tagName === 'AUDIO';
  }

  function discoverShadows(root) {
    var media = inspectMediaNode(root);
    if (root.childElementCount === 0) return media;
    var nodes = root.querySelectorAll('*');
    for (var i = 0; i < nodes.length; i += 1) {
      if (inspectMediaNode(nodes[i])) media = true;
    }
    return media;
  }

  function pruneShadows() {
    var kept = mediaRoots.filter(function (root) {
      if (!root.host || (root.host.isConnected !== false && (!root.host.ownerDocument || root.host.ownerDocument === document))) return true;
      shadowMediaListeners(root, false);
      return false;
    });
    if (kept.length === mediaRoots.length) return false;
    mediaRoots = kept;
    videos = null;
    if (state.observer) {
      state.observer.disconnect();
      observeMediaRoots();
    }
    return true;
  }

  function installShadowHook() {
    try {
      var prototype = window.Element && window.Element.prototype;
      if (!prototype || typeof prototype.attachShadow !== 'function') return;
      var attachShadow = prototype.attachShadow;
      prototype.attachShadow = function () {
        var root = attachShadow.apply(this, arguments);
        if (this.isConnected && this.shadowRoot === root && state.observer && watchShadow(root)) queueScan();
        return root;
      };
      shadowHooked = true;
    } catch (_) { /* The periodic discovery path also handles unsupported WebViews. */ }
  }
  /* Динамический акцент (§2.5): кадр 16×16 раз в ~1.3 с. */
  var FRAME_SIZE = 16;
  var FRAME_INTERVAL_MS = 1300;
  /* Дедбенд для отправки кадра: меньше — только шум, больше — лишние события. */
  var FRAME_DELTA = 6;
  var VIDEO_EVENTS = [
    'play',
    'playing',
    'pause',
    'seeking',
    'seeked',
    'timeupdate',
    'ratechange',
    'loadstart',
    'error',
    'loadedmetadata',
    'emptied',
    'resize',
    'durationchange',
    'ended',
    'volumechange',
    'waiting',
    'canplay',
  ];

  var state = {
    video: null,
    applyingUntil: 0,
    playRequest: null,
    remoteSeek: null,
    waiting: false,
    lastTimePost: 0,
    volume: 1,
    frameVideo: null,
    frameStyle: null,
    frameRoot: null,
    frameHost: null,
    frameValues: null,
    frameObserver: null,
    frameRepair: null,
    /* PiP: полноэкранный кадр поверх страницы, без панелей сайта. */
    pipMode: false,
    /* Видео-окно комнаты: {x, y, w, h, r} в CSS-пикселях страницы. */
    frame: null,
    frameAncestors: [],
    observer: null,
    frameCanvas: null,
    frameTimer: null,
    frameBackground: false,
    frameSource: null,
    frameContext: null,
    frameRgb: null,
    frameColors: null,
    frameTainted: false,
    frameAt: 0,
    ageGate: true,
    ageGateSeen: null,
    ageGateAt: 0,
    ageCheckAt: -Infinity,
    browsing: searchPage,
    selection: null,
    selectionTimer: null,
    confirmed: null,
  };
  var siteQuality = !window.__heliwatchSearch && window.__heliwatchSiteQuality &&
    window.__heliwatchSiteQuality(qualityScope, post);
  var selectionKey = 0;
  var frameRouter = window.__heliwatchFrames && window.__heliwatchFrames({
    search: searchPage, send: send, area: visibleVideoArea, playbackArea: videoArea,
    localPlayable: function () {
      return state.video && state.video.readyState >= 1 && videoArea(state.video) > 0 &&
        window.getComputedStyle(state.video).visibility !== 'hidden';
    },
    refresh: function (force) {
      if (!isPageHidden()) refreshSelection(!!force && !!(state.selection && state.selection.video));
    }, render: renderFrame,
    setFrameBackground: setFrameBackground,
    hasVideo: function () { return !!state.video; },
    heartbeat: function () { emitVideo('sample'); },
  });

  function qualityScope() {
    var video = state.video;
    if (window.__heliwatchSearch || state.browsing || state.pipMode || !state.frame ||
      !video || !video.isConnected || !isVideoPage()) return null;
    var source = video.srcObject || videoSource(video);
    return source ? { video: video, source: source, href: location.href, host: location.hostname } : null;
  }

  function now() {
    return Date.now();
  }

  /** Отправка в Kotlin. Ошибки глотаем: в обычном браузере моста нет. */
  function post(payload) {
    if (frameRouter) frameRouter.post(payload);
    else send(payload);
  }

  function send(payload) {
    try {
      payload.v = VERSION;
      payload.document = hookDocument;
      if (window.HeliNative && typeof window.HeliNative.post === 'function') {
        window.HeliNative.post(JSON.stringify(payload));
      }
    } catch (error) {
      /* no-op */
    }
  }

  function countVideos() {
    try {
      return knownVideos().length;
    } catch (error) {
      return 0;
    }
  }

  function pickVideo() {
    // До смены страницы/источника продолжаем управлять подтверждённым роликом.
    var confirmed = state.confirmed;
    if (
      confirmed && !confirmed.remote && confirmed.href === location.href && confirmed.video.isConnected &&
      videoSource(confirmed.video) === confirmed.src
    ) {
      return confirmed.video;
    }
    state.confirmed = null;
    if ((state.frame || state.pipMode) && state.video && state.video.isConnected && state.video.readyState >= 1) {
      return state.video;
    }
    var videos;
    try {
      videos = knownVideos();
    } catch (error) {
      return null;
    }
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < videos.length; i += 1) {
      var video = videos[i];
      if (!video.isConnected) continue;
      var score = 0;
      try {
        if (!video.paused && video.readyState >= 1) {
          score += 4;
        }
        if (!video.muted) {
          score += 2;
        }
        score += videoArea(video) * 10;
        if (video.videoWidth) {
          score += 1;
        }
        if (videoSource(video) || playbackOwner(video)) score += 3;
      } catch (error) {
        /* элемент мог исчезнуть */
      }
      if (score > bestScore) {
        bestScore = score;
        best = video;
      }
    }
    return best;
  }

  /** Доля площади страницы, которую занимает видео: превью и мини-плеер — мелкие. */
  function videoArea(video) {
    try {
      var rect = video.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return 0;
      }
      var width = Math.max(1, window.innerWidth);
      var height = Math.max(1, window.innerHeight);
      return Math.min(1, (rect.width * rect.height) / (width * height));
    } catch (error) {
      return 0;
    }
  }

  function videoSource(video) {
    if (video.currentSrc || video.src) return String(video.currentSrc || video.src);
    var source = video.querySelector && video.querySelector('source[src]');
    return String((source && source.src) || '');
  }

  // Allplay prepares its HLS source in play(). Calling the bare media element
  // before that leaves preload=none with no src and never starts the player.
  function playbackOwner(video) {
    if (!video) return null;
    var candidates = [video.allplay, video.plyr, window.player];
    for (var i = 0; i < candidates.length; i += 1) {
      var player = candidates[i];
      if (player && player.media === video && typeof player.play === 'function') return player;
    }
    return null;
  }

  function stopVkRetry() {
    var request = state.playRequest;
    if (!request || !request.retry) return;
    request.retry = false;
    clearTimeout(request.timer);
    clearTimeout(request.expiry);
    document.removeEventListener('pointerdown', stopVkRetry, true);
    document.removeEventListener('keydown', stopVkRetry, true);
  }

  function cancelPlayRequest() {
    stopVkRetry();
    state.playRequest = null;
  }

  // VK иногда сам прерывает play() сразу после снятия паузы, в том числе
  // без отклонения Promise. Разрешаем один повтор в рамках той же команды.
  function retryVkResume(request) {
    if (!request || !request.retry || request.timer !== null || now() >= request.until) return;
    request.timer = setTimeout(function () {
      request.timer = null;
      var video = state.video;
      if (state.playRequest !== request || !request.retry || now() >= request.until || state.browsing ||
        location.href !== request.href || !video || !video.isConnected || video.ended || video.error ||
        !video.paused || (video.srcObject || videoSource(video)) !== request.source) return;
      state.applyingUntil = now() + REMOTE_GUARD_MS;
      try {
        playVideo(video, true);
      } catch (_) {
        cancelPlayRequest();
        post({ t: 'note', message: 'Сайт не смог запустить видео' });
      }
      emitVideo('remote-play');
    }, VK_RESUME_RETRY_MS);
  }

  function playVideo(video, retried) {
    cancelPlayRequest();
    var source = video.srcObject || videoSource(video);
    var request = state.playRequest = {
      source: source, href: location.href, timer: null, until: now() + REMOTE_GUARD_MS,
      retry: !retried && video.paused && !video.ended && !!source &&
        /(^|\.)(vkvideo\.ru|vk\.com|vk\.ru)$/i.test(location.hostname),
    };
    // Вмешательство пользователя в самом плеере тоже отменяет автоповтор.
    if (request.retry) {
      document.addEventListener('pointerdown', stopVkRetry, { passive: true, capture: true });
      document.addEventListener('keydown', stopVkRetry, { passive: true, capture: true });
      request.expiry = setTimeout(stopVkRetry, REMOTE_GUARD_MS);
    }
    ensureSound(video);
    var owner = playbackOwner(video);
    var promise;
    try {
      promise = owner ? owner.play() : video.play();
    } catch (error) {
      if (request.retry && error && error.name === 'AbortError') return retryVkResume(request);
      cancelPlayRequest();
      throw error;
    }
    if (video.paused) retryVkResume(request);
    if (promise && typeof promise.then === 'function') {
      promise.then(function () {
        if (state.playRequest === request) emitVideo('remote-play');
      }, function (error) {
        if (state.playRequest !== request) return;
        if (error && error.name === 'AbortError') retryVkResume(request);
        else {
          cancelPlayRequest();
          post({ t: 'note', message: 'Сайт не смог запустить видео' });
        }
        emitVideo('remote-play');
      });
    }
  }

  function seekVideo(video, target) {
    target = Math.max(0, target);
    // seeked может прийти через несколько секунд после подгрузки сегмента.
    // Ждём подтверждение именно этой позиции и этого источника.
    var before = video.currentTime;
    var seek = state.remoteSeek = { source: video.srcObject || videoSource(video), time: target };
    try {
      video.currentTime = target;
      // Браузер может ограничить позицию доступным диапазоном трансляции.
      if (video.currentTime !== before) seek.time = video.currentTime;
    } catch (error) {
      state.remoteSeek = null;
      throw error;
    }
  }

  function isVideoPage() {
    var host = location.hostname;
    if (/(^|\.)google\./i.test(host)) {
      return false;
    }
    if (/(^|\.)youtube\.com$/i.test(host)) {
      // У результатов и ленты бывают большие автоплей-превью, это не плеер.
      return (/^\/watch\/?$/.test(location.pathname) && /(?:\?|&)v=[^&]+/.test(location.search)) ||
        /^\/(shorts|live|embed)\/[^/]+/.test(location.pathname);
    }
    return true;
  }

  /** Для выбора важна видимая часть, а не полный размер плеера за экраном. */
  function visibleVideoArea(video) {
    try {
      var rect = video.getBoundingClientRect();
      var viewport = window.visualViewport;
      var x = viewport ? viewport.offsetLeft : 0;
      var y = viewport ? viewport.offsetTop : 0;
      var width = viewport ? viewport.width : window.innerWidth;
      var height = viewport ? viewport.height : window.innerHeight;
      var w = Math.max(0, Math.min(rect.right, x + width) - Math.max(rect.left, x));
      var h = Math.max(0, Math.min(rect.bottom, y + height) - Math.max(rect.top, y));
      var area = (w * h) / Math.max(1, width * height);
      if (!(area >= MIN_SELECTION_AREA)) {
        return 0;
      }
      if (typeof video.checkVisibility === 'function') {
        return video.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ? area : 0;
      }
      var style = window.getComputedStyle(video);
      if (style.visibility === 'hidden' || style.visibility === 'collapse') {
        return 0;
      }
      // На старом WebView checkVisibility ещё нет, а opacity не наследуется.
      for (var node = video; node; node = composedParent(node)) {
        if (window.getComputedStyle(node).opacity === '0') {
          return 0;
        }
      }
      return area;
    } catch (error) {
      return 0;
    }
  }

  function pickSelectionCandidate() {
    if (state.pipMode || state.frame || !isVideoPage()) {
      return null;
    }
    var videos = knownVideos();
    var best = null;
    var bestArea = 0;
    for (var i = 0; i < videos.length; i += 1) {
      var video = videos[i];
      if (video.readyState < 1 || video.videoWidth < 160 || video.videoHeight <= 0) {
        continue;
      }
      var src = videoSource(video);
      if (!src) {
        continue;
      }
      var area = visibleVideoArea(video);
      if (area > bestArea || (area > 0 && area === bestArea && best.video.paused && !video.paused)) {
        bestArea = area;
        best = { video: video, src: src };
      }
    }
    return frameRouter ? frameRouter.pick(best) : best;
  }

  /** Звук комнаты: снять mute, который сайт ставит автоплею. */
  function ensureSound(video) {
    try {
      if (searchPage) {
        video.muted = true;
        return;
      }
      if (video.volume !== state.volume) video.volume = state.volume;
      if (video.muted) video.muted = false;
    } catch (error) {
      /* no-op */
    }
  }

  function refreshSelection(force) {
    if (!state.browsing) {
      return null;
    }
    reportNavigation();
    var candidate = pickSelectionCandidate();
    var next = {
      href: location.href,
      video: candidate ? candidate.video : null,
      src: candidate ? candidate.src : '',
      remote: candidate && candidate.remote,
    };
    var previous = state.selection;
    if (!force && previous &&
      previous.href === next.href && previous.video === next.video && previous.src === next.src) {
      return previous;
    }
    next.key = previous && previous.href === next.href && previous.video === next.video && previous.src === next.src
      ? previous.key : ++selectionKey;
    state.selection = next;
    post({ t: 'selection', selectable: !!next.video, href: next.href, key: next.key });
    return next;
  }

  function queueSelectionScan() {
    if (!state.browsing || isPageHidden() || state.pipMode || state.frame || state.selectionTimer !== null) {
      return;
    }
    state.selectionTimer = setTimeout(function () {
      state.selectionTimer = null;
      refreshSelection(false);
    }, SELECTION_SCAN_MS);
  }

  function setBrowse(on) {
    state.browsing = on;
    if (on) {
      state.frame = null;
      renderFrame();
      refreshSelection(true);
    } else {
      clearTimeout(state.selectionTimer);
      state.selectionTimer = null;
      state.selection = null;
    }
    syncPipWindowDimensions();
    return true;
  }

  /** Только кнопка приложения может подтвердить ранее показанный и всё ещё видимый ролик. */
  function confirmSelection(cmd) {
    var previous = state.selection;
    var current = refreshSelection(false);
    if (!current || !current.video || (typeof cmd.href === 'string' && cmd.href !== current.href) ||
      (cmd.key !== undefined && cmd.key !== current.key) ||
      !previous || previous.href !== current.href ||
      previous.video !== current.video || previous.src !== current.src) {
      if (current && current === previous) {
        refreshSelection(true);
      }
      return false;
    }
    if (current.remote) return frameRouter.confirm(current, current.key);
    state.confirmed = current;
    ensureSound(current.video);
    attachVideo(current.video);
    post(snapshot({ event: 'selected', href: current.href, key: current.key, src: current.src.slice(0, 2048) }));
    return true;
  }

  function snapshot(extra) {
    var video = state.video;
    var src = video ? videoSource(video) : '';
    var payload = {
      t: 'video',
      count: countVideos(),
      found: !!(video && video.readyState >= 1 && video.videoWidth > 0),
      playing: !!(video && !video.ended && (!video.paused || (pipPlayback && pipPlayback.holdsPause(video)))),
      buffering: !!(video && !video.paused && !video.ended && (state.waiting || video.readyState < 3)),
      seeking: !!(video && video.seeking),
      time: video ? video.currentTime || 0 : 0,
      duration: video && isFinite(video.duration) ? video.duration : 0,
      rate: video ? video.playbackRate || 1 : 1,
      muted: video ? !!video.muted : false,
      width: video && video.videoWidth ? video.videoWidth : 0,
      height: video && video.videoHeight ? video.videoHeight : 0,
      src: src.slice(0, 2048),
      startable: !!(video && (src || playbackOwner(video))),
      readyState: video ? video.readyState : 0,
      networkState: video ? video.networkState || 0 : 0,
      error: video && video.error ? video.error.code : 0,
    };
    if (extra) {
      for (var key in extra) {
        if (Object.prototype.hasOwnProperty.call(extra, key)) {
          payload[key] = extra[key];
        }
      }
    }
    return payload;
  }

  function emitVideo(event) {
    post(snapshot({ event: event }));
  }

  function isRemoteGuard() {
    return now() < state.applyingUntil;
  }

  function onMediaEvent(event) {
    var type = event && event.type ? event.type : 'update';
    var video = state.video;
    if (type === 'waiting') state.waiting = true;
    if (type === 'playing' || type === 'canplay' || type === 'pause' || type === 'seeked') state.waiting = false;
    if (type === 'emptied' || type === 'ended' || type === 'error') {
      state.waiting = false;
      state.remoteSeek = null;
      cancelPlayRequest();
    }
    if (type === 'play' || type === 'playing' || type === 'loadedmetadata' || type === 'seeked' ||
      type === 'emptied' || type === 'pause' || type === 'ended' || type === 'canplay') {
      if (type === 'emptied' && state.frameSource) state.frameSource.src = null;
      scheduleFrame();
    }
    if (type === 'error' && now() - state.ageCheckAt >= SELECTION_SCAN_MS) checkAgeGate();
    if ((state.frame || state.pipMode) && state.video &&
      (type === 'playing' || type === 'loadedmetadata' ||
        (type === 'volumechange' && (state.video.muted || (state.volume > 0 && state.video.volume === 0))))) {
      ensureSound(state.video);
    }
    // Явная команда pause сначала снимает защиту PiP. Пауза от Android
    // может прийти сразу после remote-play и тоже требует восстановления.
    if (type === 'pause' && pipPlayback && pipPlayback.onPause(state.video, emitPause)) return;
    if (type === 'pause' && video.paused && state.playRequest && now() < state.playRequest.until) {
      retryVkResume(state.playRequest);
      emitVideo('remote-pause');
      return;
    }
    if (type === 'seeked' && state.remoteSeek) {
      if (video.seeking) return; // уже началась следующая перемотка
      var seek = state.remoteSeek;
      state.remoteSeek = null;
      if ((video.srcObject || videoSource(video)) === seek.source &&
        Math.abs(video.currentTime - seek.time) <= SEEK_ACK_TOLERANCE_SEC) {
        emitVideo('remote-seek');
        return;
      }
    }
    // Плеер может подтвердить setRate уже после окончания защиты по времени.
    if (type === 'ratechange' && state.remoteRateVideo === state.video) {
      if (Math.abs(state.video.playbackRate - state.remoteRate) < 0.0001) return;
      state.remoteRateVideo = null;
    }
    // События, вызванные нашей же командой, не должны уходить обратно.
    if (
      (type === 'play' || type === 'pause' || type === 'seeked' || type === 'ratechange') &&
      (isRemoteGuard() || (siteQuality && siteQuality.suppressEcho(state.video)))
    ) {
      return;
    }
    if (type === 'timeupdate') {
      var stamp = now();
      if (stamp - state.lastTimePost < TIME_UPDATE_MS) {
        return;
      }
      state.lastTimePost = stamp;
      scheduleFrame();
    }
    if (type === 'play' && pipPlayback && pipPlayback.isRecovering(state.video)) return;
    if (type === 'pause') {
      emitPause();
      return;
    }
    if (type === 'ended' || type === 'emptied') {
      if (pipPlayback && state.video) pipPlayback.cancel(state.video);
      if (type === 'ended') postNoFrame();
    }
    emitVideo(type);
  }

  function emitPause() {
    // Пауза — акцент возвращается к мятному: кадра больше нет.
    postNoFrame();
    emitVideo('pause');
  }

  function detachVideo() {
    var video = state.video;
    if (!video) {
      return;
    }
    for (var i = 0; i < VIDEO_EVENTS.length; i += 1) {
      video.removeEventListener(VIDEO_EVENTS[i], onMediaEvent, true);
    }
    state.video = null;
    state.remoteRateVideo = null;
    state.remoteSeek = null;
    state.waiting = false;
    state.applyingUntil = 0;
    cancelPlayRequest();
  }

  function attachVideo(video) {
    if (state.video === video) {
      return;
    }
    detachVideo();
    state.video = video;
    scheduleFrame();
    if (state.frame || state.pipMode) renderFrame();
    if (!video) {
      emitVideo('lost');
      return;
    }
    for (var i = 0; i < VIDEO_EVENTS.length; i += 1) {
      video.addEventListener(VIDEO_EVENTS[i], onMediaEvent, true);
    }
    if (state.frame || state.pipMode) ensureSound(video);
    emitVideo('found');
  }

  function scan() {
    reportNavigation();
    if (searchLinksDirty && !isPageHidden()) {
      searchLinksDirty = false;
      repairSearchLinks();
    }
    if (frameRouter && !frameRouter.ownsLocal()) {
      var media = queryMedia('video,audio');
      for (var i = 0; i < media.length; i += 1) {
        if (!media[i].paused) media[i].pause();
      }
      attachVideo(null);
    } else attachVideo(pickVideo());
    queueSelectionScan();
  }

  function queueScan() {
    if (scanTimer !== null || isPageHidden() || state.pipMode) return;
    scanTimer = setTimeout(function () {
      scanTimer = null;
      scan();
    }, SELECTION_SCAN_MS);
  }

  /** Google uses multiline inline links: the gap between their lines is not clickable.
   * Give result headings one continuous hit area, preserving href, handlers and history.
   */
  function repairSearchLinks() {
    if (!searchPage || (window.top && window !== window.top)) return;
    var root = document.documentElement;
    if (!root) return;
    var results = isGoogleSearch();
    if (results) root.classList.add('hw-search-results');
    else root.classList.remove('hw-search-results');
    if (!results) return;
    var links = document.querySelectorAll('a[href]');
    for (var i = 0; i < links.length; i += 1) {
      var link = links[i];
      if (!link.classList.contains('hw-search-result') && link.querySelector('h3,[role="heading"]')) {
        link.classList.add('hw-search-result');
      }
    }
    if (!searchResultStyle) {
      searchResultStyle = document.createElement('style');
      searchResultStyle.id = '__heliwatch_search_results';
      searchResultStyle.textContent = 'html.hw-search-results a.hw-search-result{display:block !important;}';
    }
    if (searchResultStyle.parentNode !== root) root.appendChild(searchResultStyle);
  }

  function reportNavigation() {
    if (!state.pipMode && location.href !== lastHref) {
      lastHref = location.href;
      state.confirmed = null;
      state.selection = null;
      searchLinksDirty = true;
      state.ageCheckAt = -Infinity;
      reportPage();
      checkAgeGate();
    }
  }

  function reportPage() {
    post({
      t: 'hook-ready',
      href: location.href,
      title: document.title,
      videoCount: countVideos() + (frameRouter ? frameRouter.count() : 0),
    });
  }

  /**
   * PiP (этап 4) и видео-окно комнаты (этап 8).
   *
   * Один и тот же приём: страница становится прозрачной, её содержимое прячется,
   * а <video> выносится в fixed-слой нужного прямоугольника. В PiP это весь
   * экран, в комнате — центральное окно, вокруг которого React рисует панели.
   * Инжект не перезагружается, позиция обновляется CSS-переменными.
   */
  var FRAME_CSS =
    'html.hw-framed,html.hw-framed body{overflow:hidden !important;}' +
    'html.hw-framed{background:#000 !important;}' +
    'html.hw-framed body{background:transparent !important;}' +
    'html.hw-framed body *:not(.hw-frame-video){visibility:hidden !important;}' +
    'html.hw-framed body .hw-frame-video{visibility:visible !important;position:fixed !important;' +
    'display:block !important;' +
    'inset:var(--hw-vy) auto auto var(--hw-vx) !important;' +
    'width:var(--hw-vw) !important;height:var(--hw-vh) !important;' +
    'min-width:0 !important;min-height:0 !important;max-width:none !important;max-height:none !important;' +
    'margin:0 !important;padding:0 !important;border:0 !important;box-sizing:border-box !important;' +
    'transform:none !important;translate:none !important;rotate:none !important;scale:none !important;' +
    'zoom:1 !important;object-fit:contain !important;object-position:center !important;' +
    'background:#000 !important;overflow:hidden !important;' +
    'border-radius:var(--hw-vr) !important;z-index:2147483647 !important;}' +
    'html.hw-framed.hw-fill-crop video.hw-frame-video{object-fit:cover !important;}' +
    'html.hw-framed video.hw-frame-video::-webkit-media-controls{display:none !important;}' +
    'html.hw-framed.hw-frame-plain,html.hw-framed .hw-frame-plain{' +
    'display:block !important;' +
    'transform:none !important;translate:none !important;rotate:none !important;scale:none !important;' +
    'zoom:1 !important;' +
    'filter:none !important;backdrop-filter:none !important;perspective:none !important;contain:none !important;' +
    'container-type:normal !important;content-visibility:visible !important;will-change:auto !important;' +
    'clip:auto !important;clip-path:none !important;mask:none !important;opacity:1 !important;}' +
    'html.hw-framed body .hw-frame-plain{overflow:visible !important;}';

  function ensureFrameStyle(host) {
    if (!state.frameStyle) {
      state.frameStyle = document.createElement('style');
      state.frameStyle.id = '__heliwatch_frame';
    }
    var style = state.frameStyle;
    if (style.textContent !== FRAME_CSS) style.textContent = FRAME_CSS;
    if (style.parentNode !== host) host.appendChild(style);
  }

  function frameVideo() {
    if (frameRouter && frameRouter.frame()) return frameRouter.frame();
    return state.video && state.video.isConnected ? state.video : null;
  }

  function sameFramePath(video) {
    if (state.frameVideo !== video) return false;
    var i = 0;
    for (var node = video && composedParent(video); node; node = composedParent(node)) {
      if (node !== state.frameAncestors[i++]) return false;
    }
    return i === state.frameAncestors.length;
  }

  function applyFrameAncestors(video) {
    var changed = !sameFramePath(video);
    if (changed) {
      if (state.frameVideo && state.frameVideo !== video) state.frameVideo.classList.remove('hw-frame-video');
      var ancestors = [];
      // Any ancestor, not just the immediate parent, can establish a fixed containing block.
      for (var node = video && composedParent(video); node; node = composedParent(node)) ancestors.push(node);
      state.frameAncestors.forEach(function (old) {
        if (ancestors.indexOf(old) === -1) old.classList.remove('hw-frame-plain');
      });
      state.frameAncestors = ancestors;
      state.frameVideo = video;
    }
    if (video && !video.classList.contains('hw-frame-video')) video.classList.add('hw-frame-video');
    state.frameAncestors.forEach(function (node) {
      if (!node.classList.contains('hw-frame-plain')) node.classList.add('hw-frame-plain');
    });
    return changed;
  }

  function onFrameMutation(records) {
    if (state.frameRepair !== null) return;
    var root = state.frameRoot;
    var style = state.frameStyle;
    var damaged = root !== document.documentElement || style.parentNode !== (document.head || root) ||
      shadowFrameStyles.some(function (item) { return item.style.parentNode !== item.root || item.style.textContent !== item.css; });
    for (var i = 0; i < records.length && !damaged; i += 1) {
      var record = records[i];
      var target = record.target;
      var shadowStyle = shadowFrameStyles.find(function (item) { return item.style === target; });
      if (shadowStyle) {
        damaged = shadowStyle.style.textContent !== shadowStyle.css;
      } else if (target === style || record.type === 'characterData') {
        damaged = style.textContent !== FRAME_CSS;
      } else if (record.type === 'childList') {
        damaged = !sameFramePath(frameVideo());
      } else if (record.attributeName === 'style') {
        damaged = FRAME_PROPERTIES.some(function (property, index) {
          return root.style.getPropertyValue(property) !== state.frameValues[index];
        });
      } else if (target === state.frameVideo) {
        damaged = !target.classList.contains('hw-frame-video');
      } else {
        damaged = (target === root && (!root.classList.contains('hw-framed') ||
          root.classList.contains('hw-pip') !== state.pipMode ||
          root.classList.contains('hw-fill-crop') !== (!!state.frame && state.frame.fullscreen && !state.pipMode))) ||
          (state.frameAncestors.indexOf(target) !== -1 && !target.classList.contains('hw-frame-plain'));
      }
    }
    // Site churn and our own writes do not schedule work unless a frame invariant actually broke.
    if (!damaged) return;
    state.frameRepair = setTimeout(function () {
      state.frameRepair = null;
      if (state.video && !state.video.isConnected) rescan();
      renderFrame();
    }, FRAME_REPAIR_MS);
  }

  function observeFrame(root, host, pathChanged) {
    var observer = state.frameObserver;
    if (!observer) {
      if (typeof MutationObserver === 'undefined') return;
      observer = state.frameObserver = new MutationObserver(onFrameMutation);
    } else if (state.frameRoot === root && state.frameHost === host && !pathChanged) {
      return;
    }
    observer.disconnect();
    observer.observe(document, { childList: true });
    observer.observe(root, { childList: true, attributeFilter: ['class', 'style'] });
    if (host !== root) observer.observe(host, { childList: true });
    observer.observe(state.frameStyle, { childList: true, characterData: true, subtree: true });
    shadowFrameStyles.forEach(function (item) {
      observer.observe(item.root, { childList: true });
      observer.observe(item.style, { childList: true, characterData: true, subtree: true });
    });
    if (state.frameVideo) observer.observe(state.frameVideo, { attributeFilter: ['class'] });
    state.frameAncestors.forEach(function (node) {
      if (node !== root) observer.observe(node, { childList: true, attributeFilter: ['class'] });
    });
  }

  var pipWindowDimensions = null;
  var pageHidden = false;

  function isPageHidden() {
    return pageHidden || document.hidden;
  }

  function restorePipWindowDimensions() {
    var saved = pipWindowDimensions;
    if (!saved) return false;
    pipWindowDimensions = null;
    saved.forEach(function (item) {
      if (!item.installed) return;
      if (item.own) Object.defineProperty(window, item.name, item.own);
      else delete window[item.name];
    });
    return true;
  }

  function syncPipWindowDimensions() {
    var active = !pageHidden && !searchPage && !state.browsing && state.frame && state.pipMode && document.documentElement;
    var changed = false;
    if (!active) {
      changed = restorePipWindowDimensions();
    } else if (!pipWindowDimensions) {
      // YouTube treats a small outer/screen area as its own PiP and pauses playback.
      // Android owns this PiP window; retain native getters and report at least screen size here.
      var saved = ['outerWidth', 'outerHeight'].map(function (name) {
        var owner = window;
        var descriptor;
        while (owner && !(descriptor = Object.getOwnPropertyDescriptor(owner, name))) {
          owner = Object.getPrototypeOf(owner);
        }
        return { name: name, own: Object.getOwnPropertyDescriptor(window, name), native: descriptor, installed: false };
      });
      pipWindowDimensions = saved;
      try {
        saved.forEach(function (item, index) {
          Object.defineProperty(window, item.name, {
            configurable: true,
            enumerable: item.own ? item.own.enumerable : true,
            get: function () {
              var descriptor = item.native;
              var nativeValue = descriptor && (descriptor.get ? descriptor.get.call(window) : descriptor.value);
              var screenValue = window.screen && window.screen[index === 0 ? 'width' : 'height'];
              return Math.max(Number(nativeValue) || 0, Number(screenValue) || 0);
            },
          });
          item.installed = true;
        });
        changed = true;
      } catch (_) {
        // Some WebViews expose non-configurable properties; never leave half an override installed.
        restorePipWindowDimensions();
      }
    }
    // Native resize may already have run before the PiP callback. Refresh the site's cached decision.
    if (changed && typeof window.dispatchEvent === 'function' && typeof window.Event === 'function') {
      window.dispatchEvent(new window.Event('resize'));
    }
  }

  function clearFrameRoot(root) {
    root.classList.remove('hw-framed');
    root.classList.remove('hw-pip');
    root.classList.remove('hw-fill-crop');
    FRAME_PROPERTIES.forEach(function (property) { root.style.removeProperty(property); });
  }

  function renderFrame() {
    syncPipWindowDimensions();
    clearTimeout(state.frameRepair);
    state.frameRepair = null;
    var root = document.documentElement;
    var frame = state.frame;
    if (!root || (!frame && !state.pipMode)) {
      if (state.frameObserver) state.frameObserver.disconnect();
      if (state.frameRoot) clearFrameRoot(state.frameRoot);
      state.frameObserver = state.frameRoot = state.frameHost = state.frameValues = null;
      applyFrameAncestors(null);
      shadowFrameStyles.forEach(function (item) { item.style.remove(); });
      shadowFrameStyles = [];
      return;
    }
    if (state.frameRoot && state.frameRoot !== root) clearFrameRoot(state.frameRoot);
    var host = document.head || root;
    ensureFrameStyle(host);
    if (!root.classList.contains('hw-framed')) root.classList.add('hw-framed');
    if (root.classList.contains('hw-pip') !== state.pipMode) root.classList.toggle('hw-pip', state.pipMode);
    var cropFullscreen = !!(frame && frame.fullscreen && !state.pipMode);
    if (root.classList.contains('hw-fill-crop') !== cropFullscreen) root.classList.toggle('hw-fill-crop', cropFullscreen);
    var viewport = window.visualViewport;
    var left = viewport ? viewport.offsetLeft : 0;
    var top = viewport ? viewport.offsetTop : 0;
    var values;
    if (state.pipMode || (frame && frame.fill)) {
      values = [left + 'px', top + 'px', viewport ? viewport.width + 'px' : '100vw',
        viewport ? viewport.height + 'px' : '100vh', '0px'];
    } else {
      // Layout viewport сайта может отличаться от viewport React; пересчитываем
      // исходную рамку и при масштабировании или сдвиге visual viewport.
      var ratio = frame.dpr / ((window.devicePixelRatio || 1) * (viewport && viewport.scale || 1));
      values = [(left + frame.x * ratio) + 'px', (top + frame.y * ratio) + 'px',
        (frame.w * ratio) + 'px', (frame.h * ratio) + 'px', (frame.r * ratio) + 'px'];
    }
    FRAME_PROPERTIES.forEach(function (property, index) {
      if (root.style.getPropertyValue(property) !== values[index]) root.style.setProperty(property, values[index]);
    });
    state.frameValues = values;
    var video = frameVideo();
    var pathChanged = applyFrameAncestors(video);
    // Document CSS cannot reach VK Video's open shadow tree. Keep the media in
    // its original player and install the same frame rules at each shadow boundary.
    var trees = [];
    for (var node = video; node; node = composedParent(node)) {
      var tree = node.getRootNode && node.getRootNode();
      if (!tree || !tree.host || trees.indexOf(tree) !== -1) continue;
      trees.push(tree);
      var item = shadowFrameStyles.find(function (entry) { return entry.root === tree; });
      if (!item) {
        item = { root: tree, style: document.createElement('style') };
        shadowFrameStyles.push(item);
        pathChanged = true;
      }
      item.css = FRAME_CSS.replace(/html\.hw-framed\.hw-fill-crop /g, ':host-context(html.hw-framed.hw-fill-crop) ')
        .replace(/html\.hw-framed body /g, ':host-context(html.hw-framed) ')
        .replace(/html\.hw-framed /g, ':host-context(html.hw-framed) ');
      if (item.style.textContent !== item.css) item.style.textContent = item.css;
      if (item.style.parentNode !== tree) tree.appendChild(item.style);
    }
    shadowFrameStyles = shadowFrameStyles.filter(function (item) {
      if (trees.indexOf(item.root) !== -1) return true;
      item.style.remove();
      pathChanged = true;
      return false;
    });
    observeFrame(root, host, pathChanged);
    state.frameRoot = root;
    state.frameHost = host;
  }

  function setPipMode(on) {
    try {
      if (frameRouter) frameRouter.apply({ cmd: 'setPip', on: !!on });
      state.pipMode = !!on;
      syncObservers();
      scheduleFrame();
      renderFrame();
      if (on && state.video) ensureSound(state.video);
      refreshSelection(false);
      return true;
    } catch (error) {
      return false;
    }
  }

  /** Видео-окно комнаты: прямоугольник в CSS-пикселях страницы. */
  function setWindowMode(on, cmd) {
    try {
      var wasFramed = !!state.frame;
      if (!on) {
        state.frame = null;
      } else {
        var x = Number(cmd.x);
        var y = Number(cmd.y);
        var w = Number(cmd.w);
        var h = Number(cmd.h);
        if (!isFinite(x) || !isFinite(y) || !isFinite(w) || !isFinite(h) || w <= 0 || h <= 0) {
          return false;
        }
        state.frame = { x: x, y: y, w: w, h: h, fill: cmd.fill === true, r: Number(cmd.radius) || 0,
          dpr: Number(cmd.dpr) || window.devicePixelRatio || 1, fullscreen: cmd.fullscreen === true };
      }
      if (frameRouter) frameRouter.apply(cmd);
      if (wasFramed !== on && isPageHidden()) syncObservers();
      renderFrame();
      // В окне комнаты звук не должен остаться выключенным страницей.
      if (on && (!frameRouter || frameRouter.ownsLocal())) {
        var framed = state.video || pickVideo();
        if (framed) {
          ensureSound(framed);
        }
      }
      refreshSelection(false);
      return true;
    } catch (error) {
      return false;
    }
  }

  // ---------- Динамический акцент (§2.5, этап 7) ----------

  function linearize(channel) {
    var value = Math.min(255, Math.max(0, channel)) / 255;
    return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  }

  function encodeLinear(value) {
    var clamped = Math.min(1, Math.max(0, value));
    var encoded =
      clamped <= 0.0031308
        ? clamped * 12.92
        : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return Math.round(Math.min(1, Math.max(0, encoded)) * 255);
  }

  /** Средний цвет в линейном пространстве, без почти чёрных и белых пикселей. */
  function averageFrame(data, quadrant) {
    var r = 0;
    var g = 0;
    var b = 0;
    var weight = 0;
    var pixels = Math.floor(data.length / 4);
    for (var i = 0; i < pixels; i += 1) {
      if (typeof quadrant === 'number' &&
        ((i % FRAME_SIZE < FRAME_SIZE / 2 ? 0 : 1) +
        (Math.floor(i / FRAME_SIZE) < FRAME_SIZE / 2 ? 0 : 2)) !== quadrant) continue;
      var offset = i * 4;
      if (data[offset + 3] < 24) {
        continue;
      }
      var lr = linearize(data[offset]);
      var lg = linearize(data[offset + 1]);
      var lb = linearize(data[offset + 2]);
      var luminance = 0.2126 * lr + 0.7152 * lg + 0.0722 * lb;
      if (luminance < 0.02 || luminance > 0.95) {
        continue;
      }
      r += lr;
      g += lg;
      b += lb;
      weight += 1;
    }
    if (weight === 0) {
      return null;
    }
    return {
      r: encodeLinear(r / weight),
      g: encodeLinear(g / weight),
      b: encodeLinear(b / weight),
    };
  }

  function frameChanged(next) {
    var previous = state.frameRgb;
    if (!next || !previous) {
      return next !== previous;
    }
    return (
      Math.abs(next.r - previous.r) > FRAME_DELTA ||
      Math.abs(next.g - previous.g) > FRAME_DELTA ||
      Math.abs(next.b - previous.b) > FRAME_DELTA
    );
  }

  function scheduleFrame() {
    if (frameSamplingSuspended()) {
      clearTimeout(state.frameTimer);
      state.frameTimer = null;
      return;
    }
    var video = state.video;
    var source = video && (video.srcObject || videoSource(video));
    if ((!video && state.frameSource) || (video && (!state.frameSource ||
      state.frameSource.video !== video || state.frameSource.src !== source))) {
      postNoFrame();
      state.frameSource = video && { video: video, src: source };
      state.frameCanvas = state.frameContext = state.frameRgb = state.frameColors = null;
      state.frameTainted = false;
    }
    var paused = video && video.paused;
    var canSample = video && video.isConnected && video.videoWidth && video.readyState >= 2 && !video.ended && !state.frameTainted &&
      (!paused || state.frameSource.time !== video.currentTime);
    if (!canSample) {
      clearTimeout(state.frameTimer);
      state.frameTimer = null;
    } else if (state.frameTimer === null) {
      state.frameTimer = setTimeout(sampleFrame, FRAME_INTERVAL_MS);
    }
  }

  function sampleFrame() {
    state.frameTimer = null;
    var video = state.video;
    if (frameSamplingSuspended() || !video || !video.isConnected ||
      !video.videoWidth || video.ended || video.readyState < 2) return;
    state.frameSource.time = video.currentTime;
    try {
      if (!state.frameCanvas) {
        state.frameCanvas = document.createElement('canvas');
        state.frameCanvas.width = FRAME_SIZE;
        state.frameCanvas.height = FRAME_SIZE;
        state.frameContext = state.frameCanvas.getContext('2d', { willReadFrequently: true });
      }
      var context = state.frameContext;
      if (!context) {
        return;
      }
      context.drawImage(video, 0, 0, FRAME_SIZE, FRAME_SIZE);
      var frame = context.getImageData(0, 0, FRAME_SIZE, FRAME_SIZE);
      var rgb = averageFrame(frame.data);
      var colors = [0, 1, 2, 3].map(function (quadrant) { return averageFrame(frame.data, quadrant) || rgb; });
      state.frameTainted = false;
      var changed = !state.frameColors || colors.some(function (color, index) {
        var previous = state.frameColors && state.frameColors[index];
        return color && (!previous || Math.abs(color.r - previous.r) > FRAME_DELTA ||
          Math.abs(color.g - previous.g) > FRAME_DELTA || Math.abs(color.b - previous.b) > FRAME_DELTA);
      });
      if (!frameChanged(rgb) && !changed && now() - state.frameAt < 2500) {
        scheduleFrame();
        return;
      }
      state.frameRgb = rgb;
      state.frameColors = colors;
      state.frameAt = now();
      post({
        t: 'frame',
        rgb: rgb,
        colors: colors,
        w: video.videoWidth || 0,
        h: video.videoHeight || 0,
      });
    } catch (error) {
      // Чужое видео на canvas: getImageData бросает SecurityError. Сообщаем один
      // раз — Android сможет использовать существующее превью кадра.
      if (error && error.name === 'SecurityError') {
        state.frameTainted = true;
        state.frameRgb = null;
        state.frameColors = null;
        post({ t: 'frame', rgb: null, tainted: true, w: 0, h: 0 });
      }
    }
    scheduleFrame();
  }

  function frameSamplingSuspended() {
    // PlaybackWebView can report a visible document while the Activity is paused.
    return searchPage || state.pipMode || state.frameBackground || isPageHidden();
  }

  function setFrameBackground(on) {
    if (state.frameBackground === on) return;
    state.frameBackground = on;
    if (frameRouter) frameRouter.setFrameBackground(on);
    scheduleFrame();
  }

  function postNoFrame() {
    if (state.frameTainted) {
      return;
    }
    if (state.frameRgb === null) {
      return;
    }
    state.frameRgb = null;
    state.frameColors = null;
    post({ t: 'frame', rgb: null, w: 0, h: 0 });
  }

  // ---------- Age-gate YouTube: best effort (этап 7) ----------

  /**
   * Не обходим ограничение: только сообщаем React, что сайт просит подтвердить
   * возраст. Пользователь сам решает — войти в аккаунт в окне сайта или открыть
   * видео в браузере. Флаг выключается командой setAgeGate из настроек.
   */
  function checkAgeGate() {
    if (!state.ageGate || state.pipMode || isPageHidden() || searchPage ||
      (window.parent && window.parent !== window)) {
      return;
    }
    state.ageCheckAt = now();
    var detected = false;
    var hint = '';
    try {
      var nodes = document.querySelectorAll(AGE_GATE_SELECTOR);
      for (var i = 0; i < nodes.length && i < 8; i += 1) {
        var node = nodes[i];
        if (!node.getClientRects().length) {
          continue;
        }
        var text = String(node.textContent || '').slice(0, 400);
        if (/sign in to confirm|подтверд|возраст|age.?gate|18\+/i.test(text)) {
          detected = true;
          hint = text.slice(0, 120);
          break;
        }
      }
      if (!detected && (!state.video || state.video.readyState < 2 || state.video.error) &&
        /(^|\.)youtube\.com$/i.test(location.hostname)) {
        var bodyText = String((document.body && document.body.innerText) || '').slice(0, 4000);
        if (/sign in to confirm your age|подтвердите свой возраст/i.test(bodyText)) {
          detected = true;
          hint = 'YouTube просит подтвердить возраст';
        }
      }
    } catch (error) {
      return;
    }
    var stamp = now();
    var changed = state.ageGateSeen !== detected;
    var stale = detected && stamp - state.ageGateAt > 30000;
    if (!changed && !stale) {
      return;
    }
    state.ageGateSeen = detected;
    state.ageGateAt = stamp;
    post({
      t: 'age-gate',
      detected: detected,
      host: location.hostname,
      hint: hint,
    });
  }

  function mutePreview(event) {
    var media = event.target;
    if (searchPage && media && /^(VIDEO|AUDIO)$/i.test(media.tagName) && !media.muted) media.muted = true;
  }

  function mediaChanged(event) {
    var media = event.target;
    if (!media || !/^(VIDEO|AUDIO)$/i.test(media.tagName)) return;
    if (event.type === 'play' && frameRouter && !frameRouter.ownsLocal()) media.pause();
    if (event.type === 'play') mutePreview(event);
    if (media !== state.video && media.tagName === 'VIDEO') {
      if (videos && videos.indexOf(media) === -1) videos = null;
      if (isPageHidden() || state.pipMode) {
        if (!state.video || !state.video.isConnected) scan();
      } else queueScan();
    }
    else queueSelectionScan();
  }

  function shadowMediaListeners(root, on) {
    var method = on ? 'addEventListener' : 'removeEventListener';
    ['play', 'loadedmetadata', 'emptied', 'resize'].forEach(function (type) {
      root[method](type, mediaChanged, true);
    });
    root[method]('volumechange', mutePreview, true);
  }

  function isGoogleSearch() {
    return searchPage && (!window.top || window === window.top) &&
      /(^|\.)google\.(com|[a-z]{2}|com\.[a-z]{2}|co\.[a-z]{2})$/i.test(location.hostname) &&
      location.pathname === '/search';
  }

  function mediaMutations(records) {
    var dirty = false;
    var removed = false;
    for (var i = 0; i < records.length; i += 1) {
      var record = records[i];
      // Look for media and open shadow roots only in newly attached branches.
      for (var j = 0; j < record.addedNodes.length; j += 1) {
        var node = record.addedNodes[j];
        if (node.nodeType === 1 && node.isConnected && discoverShadows(node)) dirty = true;
      }
      removed = removed || record.removedNodes.length > 0;
    }
    if (removed) {
      var rootsRemoved = pruneShadows();
      dirty = dirty || rootsRemoved || !!(videos && videos.some(function (video) {
        return !video.isConnected || video.ownerDocument && video.ownerDocument !== document;
      }));
    }
    if (dirty) videos = null;
    if (isGoogleSearch()) searchLinksDirty = true;
    if (dirty || !videos || searchLinksDirty || location.href !== lastHref) queueScan();
  }

  function observeMediaRoots() {
    mediaRoots.forEach(function (root) {
      state.observer.observe(root, { childList: true, subtree: true });
    });
  }

  function rescan() {
    pruneShadows();
    discoverShadows(document);
    shadowFallbackAt = now();
    videos = null;
    scan();
  }

  function onNavigation() {
    if (state.pipMode || location.href === lastHref) return;
    if (state.observer) scan();
    else rescan();
  }

  function reconcile() {
    var visible = !isPageHidden() && !state.pipMode;
    // Declarative roots and calls through a saved attachShadow can bypass the hook.
    var fallback = visible && (!state.observer || !shadowHooked || state.browsing || !state.video);
    var playerMissing = !state.observer && !state.video && (state.pipMode || state.frame) &&
      (!frameRouter || frameRouter.ownsLocal());
    var delay = state.observer && shadowHooked ? SHADOW_RECHECK_MS : SHADOW_FALLBACK_MS;
    if ((state.video && !state.video.isConnected) || ((fallback || playerMissing) && now() - shadowFallbackAt >= delay)) {
      rescan();
    } else if (!state.pipMode && location.href !== lastHref) {
      onNavigation();
    } else if (visible && !state.frame && knownVideos().length > 1) {
      scan();
    } else if (visible) {
      queueSelectionScan();
    }
    if (visible && now() - state.ageCheckAt >= AGE_CHECK_MS) checkAgeGate();
  }

  function syncObservers() {
    var hidden = isPageHidden();
    if (hidden || state.pipMode) {
      if (state.observer) state.observer.disconnect();
      state.observer = null;
      clearTimeout(scanTimer);
      clearTimeout(state.selectionTimer);
      scanTimer = state.selectionTimer = null;
    } else if (!state.observer) {
      if (typeof MutationObserver !== 'undefined') {
        state.observer = new MutationObserver(mediaMutations);
        observeMediaRoots();
      }
      searchLinksDirty = true;
      rescan();
    }
    // Framed playback retains its targeted observer and a cheap disconnect check.
    clearInterval(reconcileTimer);
    reconcileTimer = !hidden || state.frame || state.pipMode ? setInterval(reconcile, RECONCILE_MS) : null;
  }

  function visibilityChanged() {
    syncObservers();
    scheduleFrame();
    if (!isPageHidden() && now() - state.ageCheckAt >= AGE_CHECK_MS) checkAgeGate();
  }

  installShadowHook();

  function boot() {
    try {
      shadowMediaListeners(document, true);
      // Только наблюдаем: ни события указателя, ни drag, ни навигацию не перехватываем.
      var passiveCapture = { passive: true, capture: true };
      document.addEventListener('scroll', queueSelectionScan, passiveCapture);
      document.addEventListener('visibilitychange', visibilityChanged);
      window.addEventListener('pagehide', function () {
        pageHidden = true;
        restorePipWindowDimensions();
        visibilityChanged();
      });
      window.addEventListener('pageshow', function () {
        pageHidden = false;
        renderFrame();
        visibilityChanged();
      });
      window.addEventListener('popstate', onNavigation);
      window.addEventListener('hashchange', onNavigation);
      // При pinch-zoom/панораме fixed-кадр надо пересчитать: иначе видео
      // уезжает за пределы окна комнаты.
      var viewport = window.visualViewport;
      if (viewport) {
        viewport.addEventListener('resize', renderFrame);
        viewport.addEventListener('scroll', renderFrame);
        viewport.addEventListener('resize', queueSelectionScan, { passive: true });
        viewport.addEventListener('scroll', queueSelectionScan, { passive: true });
      }
      window.addEventListener('resize', renderFrame);
      window.addEventListener('resize', queueSelectionScan, { passive: true });
    } catch (error) {
      /* no-op */
    }
    syncObservers();
    if (isPageHidden()) rescan();
    if (searchPage) queryMedia('video,audio').forEach(function (media) { media.muted = true; });
    reportPage();
    checkAgeGate();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  window.__heliwatch = {
    version: VERSION,
    samplePlayback: function () {
      if (!state.observer || (state.video && !state.video.isConnected)) rescan();
      else scan();
      emitVideo('sample');
      return true;
    },
    probe: function () {
      rescan();
      reportPage();
      return true;
    },
    setPip: setPipMode,
    prepareBackgroundPlayback: function () {
      setFrameBackground(true);
      if (frameRouter && frameRouter.call('prepareBackgroundPlayback', [])) return;
      if (pipPlayback && !state.browsing) pipPlayback.prepareBackground(state.video);
    },
    preparePipPlayback: function () {
      if (frameRouter && frameRouter.call('preparePipPlayback', [])) return;
      if (pipPlayback && !state.browsing) pipPlayback.prepare(state.video);
    },
    enterPipPlayback: function () {
      if (frameRouter && frameRouter.call('enterPipPlayback', [])) return;
      if (pipPlayback) pipPlayback.enter();
    },
    endBackgroundPlayback: function () {
      setFrameBackground(false);
      if (frameRouter && frameRouter.call('endBackgroundPlayback', [])) return;
      if (pipPlayback) pipPlayback.endBackground();
    },
    resetPipPlayback: function (reportPause) {
      setFrameBackground(false);
      if (frameRouter && frameRouter.call('resetPipPlayback', [reportPause])) return;
      if (pipPlayback) pipPlayback.reset(reportPause);
    },
    apply: function (cmd) {
      try {
        if (!cmd || typeof cmd !== 'object') {
          return false;
        }
        var name = String(cmd.cmd || '');
        if (name === 'adoptPlayback') {
          if (!searchPage || !isFinite(cmd.document)) return false;
          hookDocument = window.__heliwatchDocument = cmd.document;
          searchPage = window.__heliwatchSearch = false;
          state.browsing = false;
          state.selection = null;
          if (frameRouter) frameRouter.adopt(cmd.document, cmd.player);
          if (!siteQuality && window.__heliwatchSiteQuality) siteQuality = window.__heliwatchSiteQuality(qualityScope, post);
          scan();
          scheduleFrame();
          checkAgeGate();
          if (state.video) ensureSound(state.video);
          reportPage();
          emitVideo('sample');
          return true;
        }
        if (name === 'selectPlayer') {
          if (!frameRouter || !frameRouter.select(cmd.player)) return false;
          scan();
          emitVideo('sample');
          return true;
        }
        if (name === 'probeQuality' || name === 'setQuality' || name === 'closeQuality') {
          if (frameRouter && frameRouter.apply(cmd)) return true;
          return !!(siteQuality && siteQuality.apply(cmd));
        }
        if (name === 'setAgeGate') {
          // Настройка «подсказка age-gate» не требует видео на странице.
          state.ageGate = !!cmd.on;
          if (state.ageGate) checkAgeGate();
          if (!state.ageGate && state.ageGateSeen) {
            state.ageGateSeen = false;
            post({ t: 'age-gate', detected: false, host: location.hostname, hint: '' });
          }
          return true;
        }
        if (name === 'setBrowse') {
          return setBrowse(!!cmd.on);
        }
        if (name === 'confirmSelection') {
          return confirmSelection(cmd);
        }
        if (name === 'setWindow') {
          // Видео-окно комнаты: не требует, чтобы видео уже нашлось.
          return setWindowMode(!!cmd.on, cmd);
        }
        if (name === 'setPip') {
          return setPipMode(!!cmd.on);
        }
        if (name !== 'setVolume' && frameRouter && frameRouter.apply(cmd)) return true;
        // В паузе сайт мог заменить <video> раньше отложенного сканирования DOM.
        if (state.video ? !state.video.isConnected : name !== 'setVolume') rescan();
        var video = frameRouter && !frameRouter.ownsLocal() ? null : state.video;
        if (name === 'setVolume') {
          if (!isFinite(Number(cmd.volume))) return false;
          state.volume = Math.min(1, Math.max(0, Number(cmd.volume)));
          if (frameRouter) frameRouter.apply(cmd);
          if (video && !state.browsing) ensureSound(video);
          return true;
        }
        if (!video || state.browsing) {
          post({ t: 'note', message: 'На странице не найдено видео' });
          return false;
        }
        state.applyingUntil = now() + REMOTE_GUARD_MS;
        if (name === 'play') {
          playVideo(video, false);
        } else if (name === 'pause') {
          cancelPlayRequest();
          if (pipPlayback) pipPlayback.cancel(video);
          video.pause();
        } else if (name === 'seek') {
          var target = Number(cmd.t);
          if (!isFinite(target)) {
            return false;
          }
          seekVideo(video, target);
        } else if (name === 'seekBy') {
          var delta = Number(cmd.delta);
          if (!isFinite(delta)) {
            return false;
          }
          seekVideo(video, (video.currentTime || 0) + delta);
        } else if (name === 'setRate') {
          var rate = Number(cmd.rate);
          if (!isFinite(rate) || rate < 0.25 || rate > 4) {
            return false;
          }
          state.remoteRateVideo = video;
          state.remoteRate = rate;
          video.playbackRate = rate;
        } else {
          return false;
        }
        emitVideo('remote-' + name);
        return true;
      } catch (error) {
        post({
          t: 'note',
          message: 'Ошибка команды: ' + (error && error.message ? error.message : error),
        });
        return false;
      }
    },
  };
})();
