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
) {
  fun apply(nowMs: Long) {
    SessionState.update(
      nowMs, playing = playing, positionMs = positionMs, durationMs = durationMs,
      playbackRate = rate, width = width, height = height, hasMedia = found,
      canControl = true, canSeek = true,
    )
  }

  companion object {
    fun from(message: JSONObject): SitePlaybackSample? {
      if (message.optString("t") != "video") return null
      val found = message.opt("found") as? Boolean ?: return null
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
        source = if (found) message.optString("src").take(2048) else "",
      )
    }

    fun clear(nowMs: Long) {
      SessionState.update(nowMs, playing = false, hasMedia = false, width = 0, height = 0)
    }
  }
}

/** A preview rectangle describes a viewport, so identity changes must not invalidate it. */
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
