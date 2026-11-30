package dev.heliwatch

import java.util.UUID

/** Monotonic anchor for the player's last sample, independent of the notification refresh rate. */
internal data class PlaybackProgress(
  val playing: Boolean = false,
  val positionMs: Long = 0,
  val durationMs: Long = 0,
  val rate: Float = 1f,
  val sampledAtMs: Long = 0,
) {
  fun positionAt(nowMs: Long): Long {
    val elapsed = (nowMs - sampledAtMs).coerceAtLeast(0)
    val position = positionMs.toDouble() + if (playing) elapsed * rate.toDouble() else 0.0
    return position.toLong().coerceIn(0, durationMs.takeIf { it > 0 } ?: Long.MAX_VALUE)
  }

  fun update(
    nowMs: Long,
    playing: Boolean?,
    positionMs: Long?,
    durationMs: Long?,
    rate: Double?,
  ): PlaybackProgress {
    val nextPlaying = playing ?: this.playing
    val nextDuration = durationMs?.takeIf { it >= 0 } ?: this.durationMs
    val nextRate = rate?.takeIf { it.isFinite() && it > 0 }?.coerceIn(0.01, 16.0)?.toFloat() ?: this.rate
    val position = positionMs?.takeIf { it >= 0 }
    if (position == null && nextPlaying == this.playing && nextRate == this.rate &&
      nextDuration == this.durationMs
    ) {
      return this
    }
    val current = (position ?: positionAt(nowMs)).coerceIn(0, nextDuration.takeIf { it > 0 } ?: Long.MAX_VALUE)
    return PlaybackProgress(nextPlaying, current, nextDuration, nextRate, nowMs)
  }
}

internal enum class VideoShape { LANDSCAPE, PORTRAIT, UNCONSTRAINED }

/** Copy of the web player's state. Only the Android main thread reads/writes it. */
internal object SessionState {
  // A process-local counter would let a stale PendingIntent match after a process restart.
  var roomId: String? = null
    private set
  var code = ""
    private set
  var title = ""
    private set
  var mode = "site"
    private set
  var voiceActive = false
    private set
  var micOn = false
    private set
  var playback = PlaybackProgress()
    private set
  var pipEnabled = true
    private set

  private var videoWidth = 0
  private var videoHeight = 0
  private var mediaAvailable: Boolean? = null
  private var legacyMediaSize = false
  private var controlsEnabled = true
  private var seekEnabled = true

  val roomActive: Boolean get() = roomId != null
  val hasMedia: Boolean get() = mediaAvailable ?: (
    playback.playing || playback.durationMs > 0 || legacyMediaSize
  )
  val playing: Boolean get() = hasMedia && playback.playing
  val canControl: Boolean get() = hasMedia && controlsEnabled
  val canSeek: Boolean get() = canControl && seekEnabled && playback.durationMs > 0
  val needsService: Boolean get() = roomActive && (hasMedia || voiceActive)

  fun begin(code: String) {
    if (roomActive && this.code == code) return
    reset()
    this.code = code
    roomId = UUID.randomUUID().toString()
  }

  fun isCurrent(id: String?): Boolean = id != null && roomId == id

  fun update(
    nowMs: Long,
    title: String? = null,
    mode: String? = null,
    playing: Boolean? = null,
    voiceActive: Boolean? = null,
    micOn: Boolean? = null,
    width: Int? = null,
    height: Int? = null,
    pipEnabled: Boolean? = null,
    positionMs: Long? = null,
    durationMs: Long? = null,
    playbackRate: Double? = null,
    hasMedia: Boolean? = null,
    canControl: Boolean? = null,
    canSeek: Boolean? = null,
  ) {
    if (!roomActive) return
    if (title != null) this.title = title.trim().take(160)
    if (mode != null && mode != this.mode) {
      this.mode = mode
      videoWidth = 0
      videoHeight = 0
      playback = PlaybackProgress()
      mediaAvailable = null
      legacyMediaSize = false
      controlsEnabled = true
      seekEnabled = true
    }
    if (voiceActive != null || micOn != null) {
      this.voiceActive = voiceActive ?: micOn ?: false
      this.micOn = this.voiceActive && (micOn ?: this.micOn)
    }
    if (width != null && height != null) legacyMediaSize = width > 0 && height > 0
    updatePip(width, height, pipEnabled)
    if (hasMedia != null) mediaAvailable = hasMedia
    if (canControl != null) controlsEnabled = canControl
    if (canSeek != null) seekEnabled = canSeek
    playback = if (mediaAvailable == false) {
      PlaybackProgress()
    } else {
      playback.update(nowMs, playing, positionMs, durationMs, playbackRate)
    }
  }

  fun updatePip(width: Int?, height: Int?, enabled: Boolean?) {
    if (!roomActive) return
    if (width != null) videoWidth = width.coerceAtLeast(0)
    if (height != null) videoHeight = height.coerceAtLeast(0)
    if (enabled != null) pipEnabled = enabled
  }

  fun videoShape(): VideoShape = when {
    videoWidth <= 0 || videoHeight <= 0 || videoWidth == videoHeight -> VideoShape.UNCONSTRAINED
    videoWidth > videoHeight -> VideoShape.LANDSCAPE
    else -> VideoShape.PORTRAIT
  }

  fun aspectRatio(): Float = if (videoWidth > 0 && videoHeight > 0) {
    (videoWidth.toFloat() / videoHeight).coerceIn(0.42f, 2.39f)
  } else {
    16f / 9f
  }

  fun mediaTitle(): String = title.ifBlank { "Комната $code" }

  fun modeLabel(): String = when (mode) {
    "local" -> "Локальный файл"
    "stream" -> "Файл хоста"
    else -> "Сайт"
  }

  fun reset() {
    roomId = null
    code = ""
    title = ""
    mode = "site"
    voiceActive = false
    micOn = false
    playback = PlaybackProgress()
    pipEnabled = true
    videoWidth = 0
    videoHeight = 0
    mediaAvailable = null
    legacyMediaSize = false
    controlsEnabled = true
    seekEnabled = true
  }
}
