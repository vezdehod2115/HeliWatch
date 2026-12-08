package dev.heliwatch

import android.content.Context
import android.media.AudioAttributes
import android.media.MediaMetadata
import android.media.session.MediaSession
import android.media.session.PlaybackState
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log

/** The service owns the system media session; the WebViews still own playback and audio focus. */
internal class MediaSessionBridge(private val context: Context, val roomId: String) {
  private data class Metadata(val title: String, val subtitle: String, val durationMs: Long, val artworkRevision: Long)
  private data class Controls(
    val progress: PlaybackProgress,
    val canControl: Boolean,
    val canSeek: Boolean,
    val showMic: Boolean,
    val micOn: Boolean,
  )

  private val session = MediaSession(context, "HeliWatch")
  private var previousMetadata: Metadata? = null
  private var previousControls: Controls? = null
  private var closed = false
  val token: MediaSession.Token get() = session.sessionToken

  init {
    try {
      @Suppress("DEPRECATION")
      session.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS or MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS)
      session.setSessionActivity(SessionNotification.launchIntent(context))
      // This describes the local output route; it does not take audio focus away from Chromium.
      session.setPlaybackToLocal(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build())
      session.setCallback(object : MediaSession.Callback() {
        override fun onPlay() = dispatch(MediaActionReceiver.ACTION_PLAY)
        override fun onPause() = dispatch(MediaActionReceiver.ACTION_PAUSE)
        override fun onStop() = dispatch(MediaActionReceiver.ACTION_PAUSE)

        override fun onSeekTo(pos: Long) {
          if (!closed) HeliWatchBridge.onMediaSeek(pos, roomId)
        }

        override fun onCustomAction(action: String, extras: Bundle?) {
          when (action) {
            CUSTOM_MIC -> dispatch(MediaActionReceiver.ACTION_MIC)
            CUSTOM_LEAVE -> dispatch(MediaActionReceiver.ACTION_LEAVE)
          }
        }
      }, Handler(Looper.getMainLooper()))
    } catch (error: RuntimeException) {
      close()
      throw error
    }
  }

  fun publish(title: String, subtitle: String, showMic: Boolean, artwork: SessionArtwork.Snapshot) {
    if (closed) return
    val progress = SessionState.playback
    // Artwork revisions must publish metadata even when title/duration/playback stay unchanged.
    val metadata = Metadata(title, subtitle, progress.durationMs, artwork.revision)
    if (metadata != previousMetadata) {
      val builder = MediaMetadata.Builder()
        .putString(MediaMetadata.METADATA_KEY_TITLE, metadata.title)
        .putString(MediaMetadata.METADATA_KEY_ARTIST, metadata.subtitle)
      if (metadata.durationMs > 0) builder.putLong(MediaMetadata.METADATA_KEY_DURATION, metadata.durationMs)
      (artwork.bitmap ?: SessionNotification.artwork(context))?.let {
        builder.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, it)
          .putBitmap(MediaMetadata.METADATA_KEY_ART, it)
          .putBitmap(MediaMetadata.METADATA_KEY_DISPLAY_ICON, it)
      }
      session.setMetadata(builder.build())
      previousMetadata = metadata
    }

    val controls = Controls(progress, SessionState.canControl, SessionState.canSeek, showMic, SessionState.micOn)
    if (controls != previousControls) {
      var actions = 0L
      if (controls.canControl) {
        actions = PlaybackState.ACTION_PLAY or PlaybackState.ACTION_PAUSE or PlaybackState.ACTION_PLAY_PAUSE or
          PlaybackState.ACTION_STOP
      }
      if (controls.canSeek) actions = actions or PlaybackState.ACTION_SEEK_TO
      val builder = PlaybackState.Builder().setActions(actions).setState(
        if (progress.playing) PlaybackState.STATE_PLAYING else PlaybackState.STATE_PAUSED,
        if (metadata.durationMs > 0) progress.positionMs else PlaybackState.PLAYBACK_POSITION_UNKNOWN,
        if (progress.playing) progress.rate else 0f,
        progress.sampledAtMs,
      )
      if (controls.showMic) {
        val mic = RoomAction.microphone(controls.micOn)
        builder.addCustomAction(CUSTOM_MIC, mic.title, mic.icon)
      }
      builder.addCustomAction(CUSTOM_LEAVE, RoomAction.leave.title, RoomAction.leave.icon)
      session.setPlaybackState(builder.build())
      previousControls = controls
    }
    if (!session.isActive) session.isActive = true
  }

  fun close() {
    closed = true
    runCatching { session.isActive = false }
    runCatching { session.release() }.onFailure { Log.w("HeliWatch", "MediaSession release", it) }
  }

  private fun dispatch(action: String) {
    if (!closed) HeliWatchBridge.onMediaAction(action, MediaActionReceiver.SOURCE_MEDIA_SESSION, roomId)
  }

  private companion object {
    const val CUSTOM_MIC = "dev.heliwatch.media.MIC"
    const val CUSTOM_LEAVE = "dev.heliwatch.media.LEAVE"
  }
}
