/* Shared by the app and the injected site player. Android arms this before pausing the Activity. */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__heliwatchPipPlayback) return;

  // WebView can pause more than once while Android hides, resizes and shows the player.
  // Recover only the source that was playing at entry, and only during this transition.
  var ENTER_TIMEOUT_MS = 1500;
  var SETTLE_MS = 2600;
  var RETRY_MS = [100, 220, 400, 700];
  var attempt = null;

  function sourceOf(video) {
    return video.srcObject || video.currentSrc || video.src;
  }

  function isCurrent(item) {
    return !!item && item.video.isConnected && item.video.readyState > 0 && !item.video.ended &&
      sourceOf(item.video) === item.source;
  }

  function finish(reportPause) {
    var item = attempt;
    if (!item) return;
    attempt = null;
    window.clearTimeout(item.timer);
    window.clearTimeout(item.retry);
    if (reportPause && isCurrent(item) && item.video.paused && item.reportPause) item.reportPause();
  }

  function recover(item) {
    if (attempt !== item || !isCurrent(item) || !item.entered || !item.video.paused ||
        item.recovering || item.retry !== null || item.tries >= RETRY_MS.length) return;
    item.retry = window.setTimeout(function () {
      item.retry = null;
      if (attempt !== item || !isCurrent(item)) return;
      // Suspended WebViews may deliver the retry before the overdue finish timer.
      if (Date.now() >= item.deadline) {
        finish(true);
        return;
      }
      if (!item.video.paused) return;
      item.tries += 1;
      item.recovering = true;
      // Keep the element, time, volume and rate intact. Never broadcast a second play to the room.
      function settle() {
        if (attempt !== item) return;
        item.recovering = false;
        // Stay armed after a successful play: the next lifecycle callback may pause it again.
        recover(item);
      }
      try {
        Promise.resolve(item.video.play()).then(settle, settle);
      } catch (_) {
        settle();
      }
    }, RETRY_MS[item.tries]);
  }

  function prepare(video) {
    if (isCurrent(attempt) && attempt.video === video) return;
    finish(false);
    if (!video || !video.isConnected || video.paused || video.ended) return;
    var item = {
      video: video, source: sourceOf(video), entered: false, background: false, tries: 0,
      deadline: Date.now() + ENTER_TIMEOUT_MS,
      recovering: false, retry: null, reportPause: null,
    };
    item.timer = window.setTimeout(function () { finish(true); }, ENTER_TIMEOUT_MS);
    attempt = item;
  }

  function enter() {
    var item = attempt;
    if (!isCurrent(item) || item.entered) return;
    if (Date.now() >= item.deadline) {
      finish(true);
      return;
    }
    item.entered = true;
    item.deadline = Date.now() + SETTLE_MS;
    window.clearTimeout(item.timer);
    item.timer = window.setTimeout(function () { finish(true); }, SETTLE_MS);
    recover(item);
  }

  window.__heliwatchPipPlayback = {
    prepare: prepare,
    enter: enter,
    prepareBackground: function (video) {
      // A background-only transition has no PiP mode callback to confirm entry.
      // Arm before Android hides the WebView; repeated calls must not extend the deadline.
      prepare(video);
      if (!isCurrent(attempt) || attempt.video !== video) return;
      attempt.background = true;
      enter();
    },
    endBackground: function () {
      if (attempt && attempt.background) finish(true);
    },
    onPause: function (video, reportPause) {
      if (!isCurrent(attempt) || attempt.video !== video) return false;
      if (Date.now() >= attempt.deadline) {
        finish(false);
        return false;
      }
      attempt.reportPause = reportPause;
      recover(attempt);
      return true;
    },
    holdsPause: function (video) {
      return isCurrent(attempt) && Date.now() < attempt.deadline && attempt.video === video && video.paused;
    },
    isRecovering: function (video) {
      return isCurrent(attempt) && Date.now() < attempt.deadline && attempt.video === video && attempt.recovering;
    },
    cancel: function (video) {
      // An explicit pause owns the result and cancels a pending recovery without publishing the deferred event.
      if (attempt && attempt.video === video) finish(false);
    },
    reset: function (reportPause) {
      finish(reportPause);
    },
  };
})();
