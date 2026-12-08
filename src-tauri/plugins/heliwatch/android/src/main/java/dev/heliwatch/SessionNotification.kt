package dev.heliwatch

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.drawable.Icon
import android.media.session.MediaSession
import android.os.Build
import android.util.Log

internal object SessionNotification {
  const val NOTIFICATION_ID = 4210
  private const val CHANNEL_ID = "heliwatch_room"
  private const val REQUEST_CONTENT = 4200
  private var artwork: Bitmap? = null

  internal data class Ui(
    val roomId: String,
    val title: String,
    val subtitle: String,
    val micOn: Boolean,
    val actions: List<RoomAction>,
    val token: MediaSession.Token?,
    val artwork: SessionArtwork.Snapshot,
  )

  fun ensureChannel(context: Context) {
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "Комната HeliWatch", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Управление воспроизведением и голосом в комнате"
        setShowBadge(false)
        enableVibration(false)
        setSound(null, null)
      },
    )
  }

  fun build(context: Context, ui: Ui): Notification {
    val media = ui.token != null
    val builder = Notification.Builder(context, CHANNEL_ID)
      .setSmallIcon(R.drawable.hw_ic_stat)
      .setContentTitle(if (media) ui.title else "Голос HeliWatch")
      .setContentText(if (media) ui.subtitle else if (ui.micOn) "Микрофон включён" else "Микрофон выключен")
      .setContentIntent(launchIntent(context))
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(false)
      .setCategory(if (media) Notification.CATEGORY_TRANSPORT else Notification.CATEGORY_SERVICE)
      .setVisibility(Notification.VISIBILITY_PUBLIC)

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
    }
    ui.actions.forEach { action ->
      builder.addAction(
        Notification.Action.Builder(
          Icon.createWithResource(context, action.icon),
          action.title,
          MediaActionReceiver.pendingIntent(context, action.id, MediaActionReceiver.SOURCE_NOTIFICATION, ui.roomId),
        ).build(),
      )
    }
    ui.token?.let {
      // A real session token makes this eligible for Android 11+ quick settings.
      // Android 13+ takes transport/custom controls from the session's PlaybackState.
      builder.setStyle(
        Notification.MediaStyle().setMediaSession(it)
          .setShowActionsInCompactView(*ui.actions.indices.take(3).toIntArray()),
      )
      (ui.artwork.bitmap ?: artwork(context))?.let { bitmap -> builder.setLargeIcon(bitmap) }
    }
    return builder.build()
  }

  fun artwork(context: Context): Bitmap? {
    artwork?.let { return it }
    return runCatching {
      val drawable = context.applicationInfo.loadIcon(context.packageManager).mutate()
      Bitmap.createBitmap(192, 192, Bitmap.Config.ARGB_8888).also {
        drawable.setBounds(0, 0, it.width, it.height)
        drawable.draw(Canvas(it))
        artwork = it
      }
    }.onFailure { Log.w("HeliWatch", "Media artwork unavailable", it) }.getOrNull()
  }

  fun launchIntent(context: Context): PendingIntent? {
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName) ?: return null
    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
    return PendingIntent.getActivity(context, REQUEST_CONTENT, intent, PendingIntent.FLAG_IMMUTABLE)
  }
}
