package dev.heliwatch

import android.app.Notification
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ServiceCompat

/** Same-process FGS for a loaded player or an active voice channel. All entry points are main-thread. */
class SessionService : Service() {
  private val handler = Handler(Looper.getMainLooper())
  private val renewWakeLock = Runnable { updateWakeLock(renew = true) }
  private var wakeLock: PowerManager.WakeLock? = null
  private var media: MediaSessionBridge? = null
  private var notificationUi: SessionNotification.Ui? = null
  private var notificationId: Int? = null
  private var foregroundType = 0
  private var microphoneRejected = false

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    pendingStartAt = null
    if (intent?.action != ACTION_START || !SessionState.needsService) {
      stopSelf(startId)
      return START_NOT_STICKY
    }
    // No snapshot is stored in the Intent: a newer update/stop may already have happened.
    instance = this
    refresh()
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    if (instance === this) {
      instance = null
      // A system stop isn't an instruction to restart from the next progress sample.
      failedRoom = SessionState.roomId
    }
    clear()
    super.onDestroy()
  }

  private fun refresh(retryMicrophone: Boolean = false) {
    val roomId = SessionState.roomId ?: return
    SessionArtwork.syncSession()
    try {
      val showMic = HeliWatchPermissions.hasAudio(this)
      val title = SessionState.mediaTitle()
      val subtitle = "Комната ${SessionState.code} · ${SessionState.modeLabel()}"
      val artwork = SessionArtwork.snapshot(roomId)
      if (media?.roomId != roomId || !SessionState.hasMedia) closeMedia()
      if (SessionState.hasMedia) {
        val session = media ?: MediaSessionBridge(this, roomId).also { media = it }
        session.publish(title, subtitle, showMic, artwork)
      }
      val actions = buildList {
        if (SessionState.canControl) add(RoomAction.playback(SessionState.playing))
        if (showMic) add(RoomAction.microphone(SessionState.micOn))
        add(RoomAction.leave)
      }
      val ui = SessionNotification.Ui(roomId, title, subtitle, SessionState.micOn, actions, media?.token, artwork)
      val id = if (ui.token != null) SessionNotification.NOTIFICATION_ID else VOICE_NOTIFICATION_ID
      val mediaType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
      } else 0
      val microphoneType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
      } else 0
      val hasMic = foregroundType and microphoneType != 0
      if (!SessionState.voiceActive || retryMicrophone) microphoneRejected = false
      val wantsMic = SessionState.voiceActive && showMic && !microphoneRejected &&
        (hasMic || HeliWatchBridge.isRoomVisible())
      val type = mediaType or if (wantsMic) microphoneType else 0
      if (notificationId != id || notificationUi != ui || foregroundType != type) {
        SessionNotification.ensureChannel(this)
        val notification = SessionNotification.build(this, ui)
        try {
          postNotification(id, notification, type)
        } catch (error: SecurityException) {
          if (!wantsMic || type == mediaType) throw error
          // Android 14+ checks microphone while-in-use access at promotion time.
          // A visibility race must not tear down an otherwise functional media card.
          microphoneRejected = true
          Log.w(TAG, "Microphone FGS type denied", error)
          postNotification(id, notification, mediaType)
          HeliWatchBridge.onServiceError("Чтобы включить микрофон в фоне, сначала откройте HeliWatch")
        }
        notificationUi = ui
      }
      updateWakeLock()
    } catch (error: RuntimeException) {
      failedRoom = roomId
      Log.e(TAG, "Could not promote or update the room service", error)
      stopNow()
      HeliWatchBridge.onServiceError("Фоновое воспроизведение недоступно")
    }
  }

  private fun postNotification(id: Int, notification: Notification, type: Int) {
    if (notificationId != id || foregroundType != type) {
      ServiceCompat.startForeground(this, id, notification, type)
      foregroundType = type
      notificationId = id
    } else {
      getSystemService(NotificationManager::class.java)?.notify(id, notification)
    }
  }

  private fun closeMedia() {
    media?.close()
    media = null
  }

  private fun clear() {
    val roomId = media?.roomId
    closeMedia()
    if (roomId != null) SessionArtwork.clear(roomId)
    releaseWakeLock()
    if (notificationId != null) {
      runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
        .onFailure { Log.w(TAG, "Could not remove the room foreground notification", it) }
      notificationId = null
    }
    notificationUi = null
    foregroundType = 0
  }

  private fun stopNow() {
    if (instance === this) instance = null
    clear()
    stopSelf()
  }

  private fun updateWakeLock(renew: Boolean = false) {
    if (notificationId == null || !SessionState.needsService || (!SessionState.playing && !SessionState.voiceActive)) {
      releaseWakeLock()
      return
    }
    try {
      val lock = wakeLock ?: getSystemService(PowerManager::class.java)
        ?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "heliwatch:room")
        ?.apply { setReferenceCounted(false) }?.also { wakeLock = it } ?: return
      if (renew && lock.isHeld) lock.release()
      if (!lock.isHeld) {
        lock.acquire(WAKE_TIMEOUT_MS)
        handler.removeCallbacks(renewWakeLock)
        handler.postDelayed(renewWakeLock, WAKE_RENEW_MS)
      }
    } catch (error: RuntimeException) {
      Log.w(TAG, "WakeLock unavailable", error)
    }
  }

  private fun releaseWakeLock() {
    handler.removeCallbacks(renewWakeLock)
    val lock = wakeLock
    wakeLock = null
    runCatching { if (lock?.isHeld == true) lock.release() }
      .onFailure { Log.w(TAG, "WakeLock release", it) }
  }

  companion object {
    private const val TAG = "HeliWatch"
    private const val ACTION_START = "dev.heliwatch.SESSION_START"
    private const val VOICE_NOTIFICATION_ID = 4211
    private const val WAKE_TIMEOUT_MS = 10 * 60 * 1000L
    private const val WAKE_RENEW_MS = 9 * 60 * 1000L
    private const val START_PENDING_MS = 5_000L

    private var instance: SessionService? = null
    private var pendingStartAt: Long? = null
    private var failedRoom: String? = null

    val isRunning: Boolean get() = instance?.notificationId != null
    val mediaSessionActive: Boolean get() = isRunning && instance?.media != null
    val hasMicrophoneType: Boolean get() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
      ((instance?.foregroundType ?: 0) and ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE != 0)

    /** A frame must only update an existing service, never initiate/retry a foreground start. */
    internal fun onArtworkChanged(roomId: String) {
      if (!SessionState.isCurrent(roomId) || !SessionState.hasMedia) return
      instance?.takeIf { it.media?.roomId == roomId }?.refresh()
    }

    /** Update in place; only an activity visible to the user may initiate a new FGS. */
    fun sync(context: Context, retry: Boolean = false): String? {
      SessionArtwork.syncSession()
      val roomId = SessionState.roomId
      if (!SessionState.needsService || roomId == null) {
        failedRoom = null
        instance?.stopNow()
        return null
      }
      if (retry) failedRoom = null
      instance?.let {
        it.refresh(retryMicrophone = retry)
        return null
      }
      if (!HeliWatchBridge.isRoomVisible() || failedRoom == roomId) return null
      val now = SystemClock.elapsedRealtime()
      if (pendingStartAt?.let { now - it < START_PENDING_MS } == true) return null
      return try {
        // A visible activity may start a regular service and promote it in onStartCommand.
        // Unlike startForegroundService, this is safe to cancel when the room closes or
        // the media disappears before onStartCommand, without a missed-promotion crash.
        checkNotNull(context.startService(Intent(context, SessionService::class.java).setAction(ACTION_START)))
        pendingStartAt = now
        null
      } catch (error: RuntimeException) {
        pendingStartAt = null
        failedRoom = roomId
        Log.e(TAG, "Could not start the room service", error)
        "Фоновое воспроизведение недоступно"
      }
    }
  }
}
