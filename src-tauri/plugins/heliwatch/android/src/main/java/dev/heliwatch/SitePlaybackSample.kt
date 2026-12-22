package dev.heliwatch

import org.json.JSONObject

/** Site samples are authoritative even while the React renderer is suspended in PiP. */
internal data class SitePlaybackSample(
  val found: Boolean,
  val playing: Boolean,
  val positionMs: Long,
  val durationMs: Long,
  val rate: Double,
  val width: Int,
  val height: Int,
  val source: String,
  private val document: Long,
  private val player: String?,
  private val roomId: String? = SessionState.roomId,
  private val resumeOnly: Boolean = false,
) {
  fun apply(nowMs: Long) {
    if (roomId == null || !SessionState.isCurrent(roomId) || SessionState.mode != "site") return
    if (!resumeOnly) lastReady = takeIf { found && document >= 0 && source.isNotBlank() }
    SessionState.update(
      nowMs, playing = playing, positionMs = positionMs, durationMs = durationMs,
      playbackRate = rate, width = width, height = height, hasMedia = found,
      canControl = found, canSeek = found && !resumeOnly,
    )
  }

  companion object {
    private var lastReady: SitePlaybackSample? = null

    fun from(message: JSONObject): SitePlaybackSample? {
      if (message.optString("t") != "video") return null
      val found = message.opt("found") as? Boolean ?: return null
      val document = message.optLong("document", -1)
      val source = (message.opt("src") as? String).orEmpty().take(2048)
      val player = message.optJSONArray("player")?.toString()
      // A paused WebView player can drop its metadata until the next play().
      // Keep the last confirmed position and artwork only for that same player.
      val previous = lastReady
      if (!found && previous != null && SessionState.hasMedia && previous.roomId == SessionState.roomId &&
        document == previous.document && source == previous.source && player == previous.player &&
        message.opt("startable") == true && message.optInt("count") > 0 && message.optInt("error") == 0) {
        return previous.copy(playing = false, resumeOnly = true)
      }
      fun seconds(key: String): Long = message.optDouble(key)
        .takeIf { it.isFinite() && it >= 0 }?.times(1_000)?.coerceAtMost(Long.MAX_VALUE.toDouble())?.toLong() ?: 0
      fun dimension(key: String): Int = message.optDouble(key)
        .takeIf { it.isFinite() && it >= 0 }?.coerceAtMost(Int.MAX_VALUE.toDouble())?.toInt() ?: 0
      return SitePlaybackSample(
        found = found,
        playing = found && message.opt("playing") == true,
        positionMs = if (found) seconds("time") else 0,
        durationMs = if (found) seconds("duration") else 0,
        rate = message.optDouble("rate").takeIf { it.isFinite() && it > 0 } ?: 1.0,
        width = if (found) dimension("width") else 0,
        height = if (found) dimension("height") else 0,
        source = if (found) source else "",
        document = document,
        player = player,
      )
    }

    fun clear(nowMs: Long) {
      lastReady = null
      SessionState.update(nowMs, playing = false, hasMedia = false, width = 0, height = 0)
    }
  }
}

/** Stores the last preview rectangle for its playback mode. */
internal class ArtworkViewport<T> {
  private var mode: String? = null
  private var rect: T? = null

  fun update(mode: String, rect: T?) {
    this.mode = mode
    this.rect = rect
  }

  fun current(mode: String): T? = rect.takeIf { this.mode == mode }

  fun reset() {
    mode = null
    rect = null
  }
}
