/* Each document owns its DOM. Messages travel through direct iframe parents so
 * cross-origin players keep their page, cookies and Referer during room playback. */
(function () {
  'use strict';
  if (window.__heliwatchFrames) return;
  window.__heliwatchFrames = function (options) {
    var nested = window.parent && window.parent !== window;
    var id = String(Date.now()) + ':' + Math.random();
    var children = [];
    var active = null;
    var pending = null;
    var activeLossTimer = null;
    var settings = {};
    var channel = 'heliwatch-frame-v1';
    var activeLossGraceMs = 5000;
    function playerPath(value) {
      return Array.isArray(value) ? value.map(function (entry) { return { url: entry.url, index: entry.index }; }) : null;
    }
    var preferred = playerPath(window.__heliwatchPlayer);
    var preferredFrame = null;
    var playbackDocument = null;
    var qualityProbe = null;
    var timer = null;
    var frameBackground = false;

    function probeQuality(child) {
      if (!qualityProbe || qualityProbe.href !== location.href || !child || !current(child) ||
        typeof child.href !== 'string') return false;
      command(child, Object.assign({}, qualityProbe, { href: child.href }));
      qualityProbe = null;
      return true;
    }

    function adoptChild(child) {
      if (playbackDocument === null || child.playbackDocument === playbackDocument) return;
      if (!preferred || !preferred.length || child.frame !== findPreferred()) return;
      child.playbackDocument = playbackDocument;
      command(child, { cmd: 'adoptPlayback', document: playbackDocument, player: preferred.slice(1) });
    }

    function frameAddress(frame) {
      try {
        // Sites rotate player mirrors by replacing src. Their lazy address is
        // the stable identity of the tab, shared across independently loaded pages.
        var value = frame.getAttribute && frame.getAttribute('data-src');
        if (!value || value === 'about:blank') value = frame.src;
        if (!value) return null;
        var url = new URL(value, location.href);
        return /^https?:$/.test(url.protocol) ? url.origin + url.pathname : null;
      } catch (_) { return null; }
    }

    function describe(frame) {
      var url = frameAddress(frame);
      var frames = document.querySelectorAll('iframe');
      var index = 0;
      for (var i = 0; i < frames.length; i += 1) {
        if (frames[i] === frame) return { url: url, index: index };
        if (frameAddress(frames[i]) === url) index += 1;
      }
      return null;
    }

    function findPreferred() {
      if (!preferred || !preferred.length) return null;
      var frames = document.querySelectorAll('iframe');
      var index = 0;
      for (var i = 0; i < frames.length; i += 1) {
        var frame = frames[i];
        if (frameAddress(frame) !== preferred[0].url) continue;
        if (index++ !== preferred[0].index) continue;
        // The room is framed before the site's off-screen lazy iframe is loaded.
        // The chosen player must not wait for scrolling or a facade click.
        if (frame.loading === 'lazy') frame.loading = 'eager';
        // Lazy player tabs expose their fresh URL here; never reuse another device's signed query token.
        if ((!frame.src || frame.src === 'about:blank') && frame.getAttribute) {
          var lazy = frame.getAttribute('data-src');
          if (lazy) frame.src = new URL(lazy, location.href).href;
        }
        return frame;
      }
      return null;
    }

    function restore() {
      var frame = findPreferred();
      if (preferredFrame !== frame) { preferredFrame = frame; options.render(); }
      if (!frame) return;
      children.forEach(function (child) {
        if (child.frame !== frame || !current(child)) return;
        var rest = preferred.slice(1);
        var key = JSON.stringify(rest);
        if (child.preference === key) return;
        child.preference = key;
        command(child, { cmd: 'selectPlayer', player: rest });
      });
    }

    function relay(child, payload) {
      var choice = describe(child.frame);
      var player = choice && choice.url ? [choice].concat(payload.player || []) : payload.player || [];
      publish(Object.assign({}, payload, { player: player }));
    }

    function send(target, data) {
      target.postMessage({ channel: channel, id: id, data: data }, '*');
    }

    function current(child) {
      return child.frame.isConnected && child.source === child.frame.contentWindow &&
        child.src === child.frame.src && Date.now() - child.at < 5000;
    }

    function area(child) {
      return current(child) ? options.area(child.frame) : 0;
    }

    function command(child, cmd) {
      if (child && current(child)) send(child.source, { command: cmd, target: child.id });
    }

    function sync(child) {
      Object.keys(settings).forEach(function (key) { command(child, settings[key]); });
    }

    function syncFrameBackground(child) {
      if (child.frameBackground === frameBackground) return;
      child.frameBackground = frameBackground;
      command(child, { frameBackground: frameBackground });
    }

    function activate(child) {
      if ((child && child.video && child.video.found) || !child) {
        if (activeLossTimer !== null) { clearTimeout(activeLossTimer); activeLossTimer = null; }
      }
      if (active === child) return;
      active = child;
      options.render();
      if (child) sync(child);
      if (child) probeQuality(child);
    }

    function loseActive() {
      if (!active) return;
      activate(null);
      publish({ t: 'video', event: 'lost', found: false, playing: false });
    }

    function deferActiveLoss() {
      if (!active || activeLossTimer !== null) return;
      activeLossTimer = setTimeout(function () {
        activeLossTimer = null;
        if (active && active.video && active.video.found) return;
        loseActive();
      }, activeLossGraceMs);
    }

    function publish(payload) {
      if (nested) send(window.parent, { event: payload });
      else options.send(payload);
    }

    function best(requireSelection) {
      var result = null;
      var score = 0;
      children = children.filter(current);
      children.forEach(function (child) {
        if (requireSelection ? !child.selection || !child.selection.selectable : !child.video ||
          (!child.video.found && !(preferred && preferred.length && child.video.count > 0))) return;
        if (requireSelection && !frameAddress(child.frame)) return;
        if (!requireSelection && preferred !== null && (!preferred.length || child.frame !== findPreferred() ||
          JSON.stringify(child.video.player || []) !== JSON.stringify(preferred.slice(1)))) return;
        var value = requireSelection ? area(child) : preferred !== null ? 1 : options.playbackArea(child.frame);
        if (value > score) { result = child; score = value; }
      });
      return result;
    }

    window.addEventListener('message', function (event) {
      var packet = event.data;
      if (!packet || packet.channel !== channel || !packet.data) return;
      var data = packet.data;
      if (nested && event.source === window.parent) {
        if (data.target !== id || !data.command || !window.__heliwatch) return;
        var cmd = data.command;
        if (typeof cmd.frameBackground === 'boolean') {
          options.setFrameBackground(cmd.frameBackground);
        } else if (cmd.method) {
          var method = window.__heliwatch[cmd.method];
          if (typeof method === 'function') method.apply(null, cmd.args || []);
        } else window.__heliwatch.apply(cmd);
        return;
      }
      if (!data.event) return;
      var child = children.find(function (item) { return item.source === event.source && current(item); });
      var frame = child && child.frame;
      if (!frame) {
        var frames = document.querySelectorAll('iframe');
        for (var i = 0; i < frames.length; i += 1) {
          if (frames[i].contentWindow === event.source && frames[i].isConnected) { frame = frames[i]; break; }
        }
        if (!frame) return;
        child = children.find(function (item) { return item.frame === frame; });
      }
      if (!child || child.id !== packet.id || child.src !== frame.src) {
        if (child) {
          children.splice(children.indexOf(child), 1);
          if (active === child) loseActive();
          if (pending && pending.child === child) pending = null;
        }
        child = { frame: frame, source: event.source, src: frame.src, id: packet.id };
        children.push(child);
      }
      child.at = Date.now();
      syncFrameBackground(child);
      scheduleTick();
      adoptChild(child);
      var payload = data.event;
      if ((payload.t === 'hook-ready' || payload.t === 'selection') && typeof payload.href === 'string') {
        var discovered = typeof child.href !== 'string';
        child.href = payload.href;
        if (discovered && active === child) probeQuality(child);
      }
      if (payload.t === 'selection') {
        child.selection = payload;
        options.refresh();
      } else if (payload.t === 'video') {
        child.video = payload;
        if (payload.event === 'selected') {
          var request = pending;
          pending = null;
          if (!request || request.child !== child || request.key !== payload.key ||
            request.href !== location.href || Date.now() > request.until || !area(child) ||
            !child.selection || !child.selection.selectable || child.selection.key !== request.key) return;
          relay(child, Object.assign({}, payload, { href: location.href, key: request.parentKey }));
          return;
        }
        if (!payload.found) {
          // Player sites may briefly detach/recreate their <video> while loading or
          // changing renditions. Keep the last selected frame until it recovers.
          if (active === child) {
            if (!child.hadPlayback && payload.count > 0) relay(child, payload);
            else deferActiveLoss();
          } else if (!active && preferred && preferred.length && child.frame === findPreferred() && payload.count > 0) {
            // Initial metadata may not be ready yet; report the selected route so the
            // room can retain its source and start it when the first frame arrives.
            activate(child);
            relay(child, payload);
          }
          return;
        }
        child.hadPlayback = true;
        if (!options.search && ((preferred && preferred.length) || !options.localPlayable())) {
          var chosen = preferred === null && active && current(active) && active.video && active.video.found ? active : best(false);
          if (!chosen) {
            deferActiveLoss();
            return;
          }
          if (activeLossTimer !== null) { clearTimeout(activeLossTimer); activeLossTimer = null; }
          activate(chosen);
          if (active === child) relay(child, payload);
        }
      } else if (active === child && (payload.t === 'frame' || payload.t === 'note' || payload.t === 'quality')) {
        publish(payload);
      }
    });

    // Periodic samples let a parent installed later discover an already playing video.
    function tick() {
      timer = null;
      if (preferred && preferred.length) restore();
      if (active && !current(active)) {
        loseActive();
      }
      var hadChildren = children.length > 0;
      children = children.filter(current);
      if (pending && Date.now() > pending.until) pending = null;
      if (hadChildren && !nested) options.refresh();
      if (nested) {
        options.refresh(true);
        // An intermediate document relays the leaf's samples through the normal route.
        if (!active && options.hasVideo()) options.heartbeat();
      }
      scheduleTick();
    }

    function scheduleTick() {
      if (timer === null && (nested && options.hasVideo() || children.length || preferred && preferred.length)) {
        timer = setTimeout(tick, 1000);
      }
    }
    scheduleTick();

    return {
      setFrameBackground: function (on) {
        frameBackground = on;
        // Keep the palette policy with the frame tree when the active player changes.
        children.filter(current).forEach(syncFrameBackground);
      },
      adopt: function (document, player) {
        options.search = false;
        playbackDocument = document;
        preferred = playerPath(player);
        children.forEach(adoptChild);
        restore();
        scheduleTick();
      },
      count: function () { return active && current(active) && active.video ? active.video.count || 0 : 0; },
      ownsLocal: function () { return !(preferred && preferred.length); },
      post: function (payload) {
        if (payload.t === 'video') {
          if (nested) scheduleTick();
          if (preferred && preferred.length) return;
          if (payload.found && options.localPlayable() && active) activate(null);
          if (active) return;
          payload.player = [];
        }
        if (active && payload.t === 'frame') return;
        publish(payload);
      },
      pick: function (local) {
        if (local) return local;
        var child = best(true);
        return child ? { video: child.frame, src: child.id + ':' + child.selection.key, remote: child } : null;
      },
      confirm: function (selection, key) {
        var child = selection.remote;
        if (!area(child) || !child.selection || !child.selection.selectable) return false;
        pending = { child: child, key: child.selection.key, parentKey: key, href: location.href, until: Date.now() + 1800 };
        command(child, { cmd: 'confirmSelection', href: child.selection.href, key: child.selection.key });
        return true;
      },
      frame: function () { return active && current(active) ? active.frame : findPreferred(); },
      select: function (player) {
        if (!Array.isArray(player) || player.length > 4) return false;
        if (JSON.stringify(player) === JSON.stringify(preferred)) return true;
        command(active, { cmd: 'pause' });
        qualityProbe = null;
        // Keep the room's last visible frame until the newly selected player reports
        // ready; a false sample here makes guests hide the video window mid-switch.
        activate(null);
        preferred = playerPath(player);
        children.forEach(function (child) { child.preference = null; });
        restore();
        scheduleTick();
        options.render();
        return true;
      },
      apply: function (cmd) {
        if (cmd.cmd === 'setWindow' || cmd.cmd === 'setPip' || cmd.cmd === 'setVolume') {
          settings[cmd.cmd] = cmd.cmd === 'setWindow' ? Object.assign({}, cmd, { fill: true }) : cmd;
        }
        if (cmd.cmd === 'probeQuality') {
          // Each iframe owns its page URL. Preserve the stale-page check at every hop.
          if (options.search || cmd.href !== location.href) return false;
          qualityProbe = cmd;
          if (active && current(active)) { probeQuality(active); return true; }
          if (!(preferred && preferred.length)) qualityProbe = null;
        } else if (cmd.cmd === 'closeQuality' && qualityProbe && qualityProbe.sessionId === cmd.sessionId) {
          qualityProbe = null;
        }
        if (!active || !current(active)) return !!(preferred && preferred.length);
        if (cmd.cmd === 'probeQuality') return true;
        command(active, settings[cmd.cmd] || cmd);
        return true;
      },
      call: function (method, args) {
        if (!active || !current(active)) return false;
        command(active, { method: method, args: args });
        return true;
      },
    };
  };
})();
