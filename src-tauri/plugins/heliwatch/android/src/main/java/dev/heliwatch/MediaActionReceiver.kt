package dev.heliwatch

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri

/** The notification/PiP PendingIntent is valid only for the room that created it. */
class MediaActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != ACTION_MEDIA) return
    val action = intent.getStringExtra(EXTRA_ACTION) ?: return
    val roomId = intent.getStringExtra(EXTRA_ROOM) ?: return
    val source = intent.getStringExtra(EXTRA_SOURCE) ?: return
    if (source != SOURCE_PIP && source != SOURCE_NOTIFICATION) return
    HeliWatchBridge.onMediaAction(action, source, roomId)
  }

  companion object {
    private const val ACTION_MEDIA = "dev.heliwatch.action.MEDIA"
    private const val EXTRA_ACTION = "action"
    private const val EXTRA_SOURCE = "source"
    private const val EXTRA_ROOM = "room"

    const val SOURCE_PIP = "pip"
    const val SOURCE_NOTIFICATION = "notification"
    const val SOURCE_MEDIA_SESSION = "media-session"

    const val ACTION_PLAY = "play"
    const val ACTION_PAUSE = "pause"
    const val ACTION_SEEK = "seek"
    const val ACTION_MIC = "mic"
    const val ACTION_LEAVE = "leave"

    internal fun pendingIntent(context: Context, action: String, source: String, roomId: String): PendingIntent {
      val intent = Intent(context, MediaActionReceiver::class.java).apply {
        this.action = ACTION_MEDIA
        // Extras do not participate in PendingIntent identity. Old play/pause buttons must
        // not turn into toggles, and an old room's buttons must never target a new room.
        data = Uri.Builder().scheme("heliwatch-media").authority("action")
          .appendPath(roomId).appendPath(source).appendPath(action).build()
        putExtra(EXTRA_ACTION, action)
        putExtra(EXTRA_SOURCE, source)
        putExtra(EXTRA_ROOM, roomId)
      }
      return PendingIntent.getBroadcast(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    }
  }
}

internal data class RoomAction(val id: String, val title: String, val icon: Int) {
  companion object {
    fun playback(playing: Boolean) = if (playing) {
      RoomAction(MediaActionReceiver.ACTION_PAUSE, "Пауза", R.drawable.hw_ic_pause)
    } else {
      RoomAction(MediaActionReceiver.ACTION_PLAY, "Воспроизвести", R.drawable.hw_ic_play)
    }

    fun microphone(on: Boolean) = if (on) {
      RoomAction(MediaActionReceiver.ACTION_MIC, "Выключить микрофон", R.drawable.hw_ic_mic)
    } else {
      RoomAction(MediaActionReceiver.ACTION_MIC, "Включить микрофон", R.drawable.hw_ic_mic_off)
    }

    val leave = RoomAction(MediaActionReceiver.ACTION_LEAVE, "Выйти из комнаты", R.drawable.hw_ic_leave)
  }
}
