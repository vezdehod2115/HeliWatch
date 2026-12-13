package dev.heliwatch

/** Artwork demand and monotonic capture deadlines for one media source. */
internal class ArtworkCapturePolicy(private val frameSettleMs: Long = 0L) {
  private var playing = false
  private var pausedPositionMs = 0L
  var frameReady = true
    private set
  // A request completing after a pause/seek can only satisfy the intent it started with.
  var frameIntent = 0L
    private set
  private var capturedIntent: Long? = null
  private var exhaustedIntent: Long? = null
  private var normalAt = 0L
  private var frameAt = 0L
  private var retryAt: Long? = null
  private var retries = 0

  fun updatePlayback(progress: PlaybackProgress, ready: Boolean, now: Long): Boolean {
    val readinessChanged = frameReady != ready
    val changed = playing != progress.playing ||
      (!progress.playing && pausedPositionMs != progress.positionMs)
    if (changed) {
      frameIntent++
      if (!progress.playing && frameSettleMs > 0L) frameAt = now + frameSettleMs
    }
    if (changed || (readinessChanged && ready)) resetRetries()
    playing = progress.playing
    if (!playing) pausedPositionMs = progress.positionMs
    frameReady = ready
    return changed || readinessChanged
  }

  fun targetChanged(now: Long) {
    resetRetries()
    // Let the first decoded React frame reach the composed window.
    if (normalAt == 0L && frameSettleMs > 0L) frameAt = now + frameSettleMs
  }

  fun deadline(): Long? {
    if (!frameReady || (!playing && (capturedIntent == frameIntent || exhaustedIntent == frameIntent))) return null
    return maxOf(retryAt ?: normalAt, frameAt)
  }

  fun started(now: Long) {
    normalAt = now + INTERVAL_MS
    retryAt = null
  }

  fun succeeded(intent: Long, now: Long) {
    if (intent != frameIntent) return
    capturedIntent = intent
    normalAt = now + INTERVAL_MS
    resetRetries()
  }

  fun failed(intent: Long, now: Long, allowRetry: Boolean = true) {
    if (intent != frameIntent) return
    if (allowRetry && retries < MAX_RETRIES) {
      retries++
      retryAt = now + RETRY_MS
    } else {
      resetRetries()
      exhaustedIntent = intent
    }
  }

  private fun resetRetries() {
    retries = 0
    retryAt = null
    exhaustedIntent = null
  }

  private companion object {
    const val INTERVAL_MS = 12_000L
    const val RETRY_MS = 1_000L
    const val MAX_RETRIES = 2
  }
}
