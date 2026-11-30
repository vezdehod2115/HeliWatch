/* Shared by the app and the injected site player. Android arms this before pausing the Activity. */
(function () {
  'use strict';
  if (typeof window === 'undefined' || window.__heliwatchPipPlayback) return;

  // A lifecycle pause is only recoverable for this one PiP transition, not in the background generally.
  var TRANSITION_MS = 1500;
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
    if (reportPause && isCurrent(item) && item.video.paused && item.reportPause) item.reportPause();
  }

  function recover(item) {
    if (!isCurrent(item) || !item.entered || item.recovering || !item.video.paused) return;
    item.recovering = true;
    // Keep the element, time, volume and rate intact. Never broadcast a second play to the room.
    function settle() {
      if (attempt === item) finish(true);
    }
    try {
      Promise.resolve(item.video.play()).then(settle, settle);
    } catch (_) {
      settle();
    }
  }

  window.__heliwatchPipPlayback = {
    prepare: function (video) {
      if (isCurrent(attempt) && attempt.video === video) return;
      finish(false);
      if (!video || !video.isConnected || video.paused || video.ended) return;
      var item = { video: video, source: sourceOf(video), entered: false, recovering: false, reportPause: null };
      item.timer = window.setTimeout(function () { finish(true); }, TRANSITION_MS);
      attempt = item;
    },
    enter: function () {
      if (!isCurrent(attempt)) return;
      attempt.entered = true;
      recover(attempt);
    },
    onPause: function (video, reportPause) {
      if (!isCurrent(attempt) || attempt.video !== video) return false;
      attempt.reportPause = reportPause;
      recover(attempt);
      return true;
    },
    isRecovering: function (video) {
      return isCurrent(attempt) && attempt.video === video && attempt.recovering;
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
