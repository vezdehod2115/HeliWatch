/* Operate the actual page player's quality API; never assign media URLs or seek. */
(function () {
  'use strict';
  // Search documents can become the room's playback document without reloading.
  // Install the factory now; apply() still rejects commands until that handoff.
  if (window.__heliwatchSiteQuality) return;

  var READ_INTERVAL_MS = 750;
  var VERIFY_INTERVAL_MS = 200;
  var VERIFY_MS = 3400;
  var MAX_OPTIONS = 20;
  var YT_HEIGHTS = { tiny: 144, small: 240, medium: 360, large: 480 };

  function call(player, method) {
    try {
      return typeof player[method] === 'function' ? player[method]() : null;
    } catch (_) {
      return null;
    }
  }

  function ytHeight(id) {
    if (id === 'highres') return 9999; // YouTube's top tier does not specify a height.
    var match = /^hd([1-9]\d{2,3})$/.exec(id);
    return match ? Number(match[1]) : YT_HEIGHTS[id];
  }

  function youtube(video) {
    var player = document.getElementById('movie_player');
    if (!player || !player.contains(video) || player.classList.contains('ad-showing') ||
      player.classList.contains('ad-interrupting')) return null;
    var setRange = typeof player.setPlaybackQualityRange === 'function';
    if ((!setRange && typeof player.setPlaybackQuality !== 'function') ||
      typeof player.getPlaybackQuality !== 'function') return null;

    var levels = call(player, 'getAvailableQualityLevels');
    levels = Array.isArray(levels) ? levels.slice(0, 64) : [];
    var actual = call(player, 'getPlaybackQuality');
    var entries = [];
    function add(id) {
      if (typeof id !== 'string' || entries.some(function (option) { return option.id === id; })) return;
      var height = ytHeight(id);
      if (typeof height !== 'number') return;
      entries.push({ id: id, height: height, label: id === 'highres' ? 'Максимальное' : height + 'p' });
    }
    levels.forEach(add);
    // Some variants expose richer data instead of the older list. Use only playable formats,
    // not Premium-gated entries or a manifest/URL inferred from the video's dimensions.
    if (entries.length < 2) {
      var data = call(player, 'getAvailableQualityData');
      if (Array.isArray(data)) data.slice(0, 64).forEach(function (entry) {
        if (entry && entry.isPlayable === true && !entry.paygatedQualityDetails) add(entry.quality);
      });
    }
    if (entries.length < 2) return null;
    var options = entries.sort(function (a, b) { return b.height - a.height; }).slice(0, MAX_OPTIONS - 1);
    var current = options.some(function (option) { return option.id === actual; }) ? actual : null;
    // `getPlaybackQuality()` usually reports the stream, not a fixed/Auto preference.
    // Offer Auto only if the live page API exposes it, and never infer it from a resolution.
    var hasAuto = levels.indexOf('auto') >= 0 || actual === 'auto';
    if (hasAuto) options.unshift({ id: 'auto', label: 'Авто' });

    return {
      target: player,
      clip: (call(player, 'getVideoData') || {}).video_id || '',
      options: options,
      current: current,
      selected: actual === 'auto' ? 'auto' : null,
      set: function (option) {
        return setRange ? player.setPlaybackQualityRange(option.id, option.id) : player.setPlaybackQuality(option.id);
      },
    };
  }

  function hasSetter(target, name) {
    for (var owner = target; owner; owner = Object.getPrototypeOf(owner)) {
      var descriptor = Object.getOwnPropertyDescriptor(owner, name);
      if (descriptor) return typeof descriptor.set === 'function';
    }
    return false;
  }

  function hls(video) {
    // hls.js does not have a global registry. Use a site-exposed instance only when it
    // is attached to this very video, not an Hls constructor, another player, or a URL.
    var exposed = window.player;
    var playerjsHls = null;
    try { if (exposed && typeof exposed.api === 'function') playerjsHls = exposed.api('hls'); } catch (_) {}
    var candidates = [video.hls, window.hls, playerjsHls,
      video.allplay && video.allplay.hls, video.plyr && video.plyr.hls,
      window.player && window.player.hls];
    for (var i = 0; i < candidates.length; i += 1) {
      var player = candidates[i];
      if (!player || player.media !== video || !Array.isArray(player.levels) ||
        typeof player.autoLevelEnabled !== 'boolean' || !Number.isInteger(player.manualLevel) ||
        !hasSetter(player, 'loadLevel')) continue;
      var levels = player.levels.slice(0, 128);
      var entries = [];
      levels.forEach(function (level, index) {
        if (!level || !Number.isInteger(level.height) || level.height < 1 || level.height > 16384) return;
        var width = Number.isInteger(level.width) && level.width > 0 && level.width <= 16384 ? level.width : 0;
        var bitrate = Number.isInteger(level.bitrate) && level.bitrate > 0 ? level.bitrate : 0;
        entries.push({
          id: 'hls:' + index + ':' + width + ':' + level.height + ':' + bitrate,
          index: index, height: level.height, bitrate: bitrate, label: level.height + 'p',
        });
      });
      if (entries.length < 2) continue;
      entries.sort(function (a, b) { return b.height - a.height || b.bitrate - a.bitrate; });
      entries = entries.slice(0, MAX_OPTIONS - 1);
      entries.forEach(function (option) {
        if (!entries.some(function (other) { return other !== option && other.height === option.height; })) return;
        var mbps = option.bitrate ? ' · ' + (option.bitrate / 1000000).toLocaleString('ru', { maximumFractionDigits: 2 }) + ' Мбит/с' : '';
        option.label += mbps + (entries.some(function (other) {
          return other !== option && other.height === option.height && other.bitrate === option.bitrate;
        }) ? ' · #' + (option.index + 1) : '');
      });
      var current = entries.find(function (option) { return option.index === player.currentLevel; });
      var selected = entries.find(function (option) { return option.index === player.manualLevel; });
      return {
        target: player,
        provider: 'hls',
        clip: '',
        options: [{ id: 'auto', index: -1, label: 'Авто' }].concat(entries),
        current: current ? current.id : null,
        selected: player.autoLevelEnabled ? 'auto' : (selected ? selected.id : null),
        set: function (option) {
          // loadLevel chooses the next loaded segment without flushing the current buffer.
          player.loadLevel = option.index;
        },
      };
    }
    return null;
  }

  function read(scope) {
    var isYoutube = /(^|\.)youtube\.com$/i.test(scope.host);
    try {
      // Do not try unrelated APIs on YouTube when the in-page player is inaccessible.
      return isYoutube ? youtube(scope.video) : allplay(scope.video) || hls(scope.video) || jwplayer(scope.video);
    } catch (_) {
      return null;
    }
  }

  function allplay(video) {
    // Allplay replaces the media element when assigning a source. The new video
    // can lose .allplay while the live instance remains exposed as window.player.
    var candidates = [video.allplay, video.plyr, window.player];
    for (var i = 0; i < candidates.length; i += 1) {
      var adapter = allplayInstance(video, candidates[i]);
      if (adapter) return adapter;
    }
    return null;
  }

  function allplayInstance(video, player) {
    // options alone can be configuration defaults; the media setter is installed only
    // after the player has connected its actual quality implementation.
    if (!player || player.media !== video || !hasSetter(video, 'quality') ||
      !hasSetter(player, 'quality') || !player.options || !Array.isArray(player.options.quality)) return null;
    var heights = player.options.quality.filter(function (height, index, values) {
      return Number.isInteger(height) && height > 0 && height <= 16384 && values.indexOf(height) === index;
    }).sort(function (a, b) { return b - a; }).slice(0, MAX_OPTIONS);
    // Allplay can switch between separate manifests instead of levels in one manifest.
    // This live source object identifies the episode across the resulting blob replacement.
    var source = player.isHls && player.currentSource;
    var variants = source && source.quality;
    if (variants && typeof variants === 'object') heights = heights.filter(function (height) {
      return typeof variants[height] === 'string' && variants[height].trim().length > 0;
    });
    var quality = Number(video.quality);
    if (heights.length < 2 || heights.indexOf(quality) < 0) return null;
    var selected = 'height:' + quality;
    var current = heights.indexOf(video.videoHeight) >= 0 ? 'height:' + video.videoHeight : null;
    return {
      target: player, provider: 'allplay', clip: variants ? source : '', switchesSource: !!variants,
      options: heights.map(function (height) { return { id: 'height:' + height, height: height, label: height + 'p' }; }),
      current: current, selected: selected,
      set: function (option) { player.quality = option.height; },
    };
  }

  function jwplayer(video) {
    if (typeof window.jwplayer !== 'function') return null;
    // Resolve only an existing registered container containing the selected video.
    // Calling jwplayer() without an id can target another video on a multi-player page.
    var container = video.closest && video.closest('.jwplayer[id]');
    if (!container || container.querySelectorAll('video').length !== 1) return null;
    var player = window.jwplayer(container.id);
    if (!player || call(player, 'getContainer') !== container ||
      typeof player.setCurrentQuality !== 'function' || typeof player.getCurrentQuality !== 'function' ||
      call(player, 'getAdState')) return null;
    var levels = call(player, 'getQualityLevels');
    if (!Array.isArray(levels)) return null;
    var entries = [];
    levels.slice(0, 128).forEach(function (level, index) {
      if (!level || typeof level.label !== 'string') return;
      if (/^auto$/i.test(level.label.trim())) {
        entries.push({ id: 'auto', index: index, label: 'Авто' });
        return;
      }
      var match = /^(\d{2,5})p\b/i.exec(level.label.trim());
      var height = Number.isInteger(level.height) ? level.height : match ? Number(match[1]) : 0;
      if (height <= 0 || height > 16384) return;
      entries.push({ id: 'jw:' + index + ':' + height, index: index, height: height, label: height + 'p' });
    });
    if (entries.filter(function (option) { return option.id !== 'auto'; }).length < 2) return null;
    entries = entries.slice(0, MAX_OPTIONS);
    var selected = entries.find(function (option) { return option.index === player.getCurrentQuality(); });
    var visual = call(player, 'getVisualQuality');
    var current = visual && visual.level && entries.find(function (option) { return option.id !== 'auto' && option.index === visual.level.index; });
    return {
      target: player, provider: 'jwplayer', clip: (call(player, 'getPlaylistItem') || {}).mediaid || '',
      options: entries, current: current ? current.id : null, selected: selected ? selected.id : null,
      set: function (option) { player.setCurrentQuality(option.index); },
    };
  }

  function sameScope(a, b) {
    return b && a.video === b.video && a.source === b.source && a.href === b.href;
  }

  function samePlayer(a, b) {
    return a && b && a.target === b.target && a.clip === b.clip;
  }

  function samePlaybackScope(a, b, owner) {
    if (sameScope(a, b)) return true;
    // Only a player with an explicit episode identity may replace its media URL.
    return !!(b && a.video === b.video && a.href === b.href && owner && owner.switchesSource &&
      samePlayer(owner, read(b)));
  }

  function validId(id) {
    return Number.isSafeInteger(id) && id > 0;
  }

  window.__heliwatchSiteQuality = function (getScope, post) {
    var session = null;
    var echo = null;

    function stop() {
      if (session) clearTimeout(session.timer);
      session = null;
    }

    function publish(item, status, adapter, result) {
      var payload = {
        t: 'quality',
        sessionId: item.id,
        status: status,
        provider: (adapter && adapter.provider) || item.provider,
        options: adapter ? adapter.options.map(function (option) { return { id: option.id, label: option.label }; }) : [],
        current: adapter ? adapter.current : null,
        selected: adapter ? adapter.selected : null,
      };
      if (result) payload.result = result;
      var signature = JSON.stringify(payload);
      if (signature === item.signature) return;
      item.signature = signature;
      post(payload);
    }

    function sample(item, result) {
      if (session !== item) return;
      clearTimeout(item.timer);
      var scope = getScope();
      if (!samePlaybackScope(item.scope, scope, item.owner)) {
        stop();
        // A search WebView must never emit any quality event, including stale evidence.
        if (!window.__heliwatchSearch) publish(item, 'stale', null);
        return;
      }
      item.scope = scope;
      var adapter = read(item.scope);
      if (adapter && item.owner && !samePlayer(item.owner, adapter)) {
        stop();
        publish(item, 'stale', null);
        return;
      }
      if (adapter && !item.owner) item.owner = { target: adapter.target, clip: adapter.clip, switchesSource: adapter.switchesSource };
      var pending = item.pending;
      if (pending && !result) {
        var outcome = null;
        if (!adapter || !adapter.options.some(function (option) { return option.id === pending.option; })) {
          outcome = 'rejected';
        } else if (!pending.awaitingAck && adapter.selected === pending.option) {
          outcome = 'selected';
        } else if (!pending.awaitingAck && adapter.current === pending.option && pending.previous !== pending.option) {
          outcome = 'playing';
        } else if (Date.now() >= pending.until) {
          outcome = 'unconfirmed';
        }
        if (outcome) result = { requestId: pending.requestId, outcome: outcome };
      }
      if (result) item.pending = null;
      item.adapter = adapter;
      publish(item, adapter ? 'ready' : 'unsupported', adapter, result);
      item.timer = setTimeout(function () { sample(item); }, item.pending ? VERIFY_INTERVAL_MS : READ_INTERVAL_MS);
    }

    return {
      apply: function (cmd) {
        if (window.__heliwatchSearch || !validId(cmd.sessionId)) return false;
        var scope = getScope();
        if (cmd.cmd === 'probeQuality') {
          stop();
          if (!scope || scope.href !== cmd.href) {
            publish({ id: cmd.sessionId, provider: null }, 'stale', null);
            return false;
          }
          session = {
            id: cmd.sessionId, scope: scope, pending: null, adapter: null,
            provider: /(^|\.)youtube\.com$/i.test(scope.host) ? 'youtube' : null,
          };
          sample(session);
          return true;
        }
        var item = session;
        if (!item || item.id !== cmd.sessionId) return false;
        if (cmd.cmd === 'closeQuality') {
          stop();
          return true;
        }
        if (cmd.cmd !== 'setQuality' || !validId(cmd.requestId) || typeof cmd.id !== 'string' || item.pending) return false;
        if (!samePlaybackScope(item.scope, scope, item.owner)) {
          sample(item);
          return false;
        }
        var adapter = read(scope);
        var option = samePlayer(item.adapter, adapter) && item.adapter.options.some(function (candidate) {
          return candidate.id === cmd.id;
        }) && adapter.options.find(function (candidate) { return candidate.id === cmd.id; });
        var rejected = { requestId: cmd.requestId, outcome: 'rejected' };
        if (!option) {
          sample(item, rejected);
          return false;
        }
        // Do not publish player-induced play/pause/seek effects as room actions.
        var until = Date.now() + VERIFY_MS;
        echo = { scope: scope, owner: item.owner, until: until };
        var pending = { option: option.id, requestId: cmd.requestId, previous: adapter.current, until: until, awaitingAck: false };
        item.pending = pending;
        try {
          var result = adapter.set(option);
          if (result === false) {
            sample(item, rejected);
            return false;
          }
          if (result && typeof result.then === 'function') {
            pending.awaitingAck = true;
            Promise.resolve(result).then(function (accepted) {
              if (item.pending !== pending) return;
              pending.awaitingAck = false;
              sample(item, accepted === false ? rejected : null);
            }, function () {
              if (item.pending === pending) sample(item, rejected);
            });
          }
        } catch (_) {
          sample(item, rejected);
          return false;
        }
        sample(item);
        return true;
      },
      suppressEcho: function (video) {
        return !!echo && echo.scope.video === video && Date.now() < echo.until &&
          samePlaybackScope(echo.scope, getScope(), echo.owner);
      },
    };
  };
})();
