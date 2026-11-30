package dev.heliwatch

import android.app.PictureInPictureParams
import android.app.RemoteAction
import android.content.pm.PackageManager
import android.graphics.Rect
import android.graphics.drawable.Icon
import android.os.Build
import android.util.Log
import android.util.Rational
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import kotlin.math.roundToInt

/** Main-thread adapter for the existing MainActivity PiP callbacks and the two WebViews. */
internal class PiPController(
  private val activity: AppCompatActivity,
  private val container: View,
  private val canAutoEnter: () -> Boolean,
  private val preparePlayback: () -> Unit,
  private val onModeChanged: (Boolean) -> Unit,
) {
  val supported = activity.packageManager.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE)
  val isInPip: Boolean get() = supported && activity.isInPictureInPictureMode
  var lastError: String? = null
    private set

  private data class Params(
    val aspect: Rational,
    val source: Rect?,
    val roomId: String?,
    val autoEnter: Boolean,
    val actions: List<RoomAction>,
  )

  private var lastParams: Params? = null
  private val layoutListener = View.OnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> apply() }

  init {
    if (supported) container.addOnLayoutChangeListener(layoutListener)
  }

  fun apply() {
    if (!supported || activity.isFinishing || activity.isDestroyed) return
    val params = params()
    if (params == lastParams) return
    runCatching {
      activity.setPictureInPictureParams(build(params))
      lastParams = params
    }.onFailure { Log.w(TAG, "setPictureInPictureParams", it) }
  }

  fun enter(): Boolean {
    lastError = when {
      !supported -> "Устройство не поддерживает PiP"
      isInPip -> return true
      !SessionState.roomActive -> "Сначала войдите в комнату"
      !SessionState.hasMedia -> "Сначала откройте видео"
      !SessionState.pipEnabled -> "PiP выключен в настройках HeliWatch"
      activity.isFinishing || activity.isDestroyed -> "Окно HeliWatch закрывается"
      else -> null
    }
    if (lastError != null) return false
    preparePlayback()
    val entered = runCatching { activity.enterPictureInPictureMode(build(params())) }
      .onFailure { Log.w(TAG, "enterPictureInPictureMode", it) }.getOrDefault(false)
    if (!entered) lastError = "Android не разрешил PiP: проверьте системные настройки HeliWatch"
    return entered
  }

  fun onUserLeaveHint() {
    if (!shouldAutoEnter() || isInPip) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      preparePlayback()
      apply()
    } else {
      enter()
    }
  }

  fun onActivityPausing() {
    // Android 12+ can enter PiP without calling onUserLeaveHint first.
    if (shouldAutoEnter()) preparePlayback()
  }

  fun onModeChanged(inPip: Boolean) {
    onModeChanged.invoke(inPip)
    apply()
  }

  fun exit() {
    if (!isInPip || activity.isFinishing || activity.isDestroyed) return
    // Android has no Activity API that dismisses PiP but leaves the task alive.
    runCatching { activity.moveTaskToBack(false) }
      .onFailure { Log.w(TAG, "moveTaskToBack from PiP", it) }
  }

  fun release() {
    container.removeOnLayoutChangeListener(layoutListener)
    lastParams = null
  }

  private fun shouldAutoEnter() = supported && SessionState.roomActive && SessionState.hasMedia &&
    SessionState.pipEnabled && canAutoEnter()

  private fun params(): Params {
    val roomId = SessionState.roomId?.takeIf { SessionState.hasMedia && SessionState.pipEnabled }
    val aspect = SessionState.aspectRatio()
    return Params(
      Rational((aspect * 1000).roundToInt(), 1000),
      if (roomId != null) sourceRect(aspect) else null,
      roomId,
      shouldAutoEnter() && !isInPip,
      buildList {
        if (roomId != null) {
          if (SessionState.canControl) add(RoomAction.playback(SessionState.playing))
          if (HeliWatchPermissions.hasAudio(activity)) add(RoomAction.microphone(SessionState.micOn))
        }
      },
    )
  }

  private fun build(params: Params): PictureInPictureParams {
    val builder = PictureInPictureParams.Builder().setAspectRatio(params.aspect)
    params.source?.let { builder.setSourceRectHint(it) }
    val roomId = params.roomId
    val actions = buildList {
      if (roomId != null) {
        params.actions.forEach { action ->
          add(RemoteAction(
            Icon.createWithResource(activity, action.icon), action.title, action.title,
            MediaActionReceiver.pendingIntent(activity, action.id, MediaActionReceiver.SOURCE_PIP, roomId),
          ))
        }
        SessionNotification.launchIntent(activity)?.let {
          add(RemoteAction(Icon.createWithResource(activity, R.drawable.hw_ic_expand), "Развернуть", "Вернуться в HeliWatch", it))
        }
      }
    }
    builder.setActions(actions.take(activity.maxNumPictureInPictureActions))
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      builder.setAutoEnterEnabled(params.autoEnter)
      builder.setSeamlessResizeEnabled(false)
    }
    return builder.build()
  }

  /** Preserve the video aspect inside the visible window for the enter/exit animation. */
  private fun sourceRect(aspect: Float): Rect? {
    val bounds = Rect()
    if (!container.getGlobalVisibleRect(bounds)) return null
    val width = minOf(bounds.width(), (bounds.height() * aspect).roundToInt())
    val height = minOf(bounds.height(), (bounds.width() / aspect).roundToInt())
    val left = bounds.left + (bounds.width() - width) / 2
    val top = bounds.top + (bounds.height() - height) / 2
    return Rect(left, top, left + width, top + height).takeUnless(Rect::isEmpty)
  }

  private companion object {
    const val TAG = "HeliWatch"
  }
}
