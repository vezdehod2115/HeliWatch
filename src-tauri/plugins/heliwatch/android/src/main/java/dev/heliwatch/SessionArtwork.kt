package dev.heliwatch

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Rect
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.PixelCopy
import android.view.View
import java.lang.ref.WeakReference
import kotlin.math.roundToInt

/**
 * Main-thread, memory-only video artwork. The bridge must explicitly identify the media before
 * requesting frames. sourceKey must change for every URL/file/page replacement, even in one room.
 *
 * videoRectInWindow is the visible VIDEO rectangle in physical window pixels (getLocationInWindow),
 * not a WebView/container rectangle. Do not request while chat/search/another view covers the video:
 * PixelCopy copies the composed window, so the caller owns this visibility/occlusion decision.
 * Call requestWhileVisible again after layout/scroll, onHidden when obscured/backgrounded, and
 * clear on room exit. No Activity is retained strongly and no bitmap is written to disk.
 */
internal object SessionArtwork {
  data class Snapshot(val bitmap: Bitmap?, val revision: Long)
  private data class Identity(val roomId: String, val sourceKey: String)
  private data class Target(
    val activity: WeakReference<Activity>,
    val rect: Rect,
    val windowWidth: Int,
    val windowHeight: Int,
  )

  private const val TAG = "HeliWatch"
  private const val MAX_EDGE = 512
  private const val REACT_FRAME_SETTLE_MS = 150L
  private val handler = Handler(Looper.getMainLooper())
  private var identity: Identity? = null
  private var target: Target? = null
  private var generation = 0L
  private var revision = 0L
  private var bitmap: Bitmap? = null
  // Remains set across clear/hide/identity changes until PixelCopy returns: never queue unbounded
  // destination bitmaps, and never recycle a destination that the native request may still write.
  private var inFlight = false
  private var policy = ArtworkCapturePolicy()
  private var scheduledAt: Long? = null
  private val tick = Runnable {
    scheduledAt = null
    captureCurrent()
  }

  fun onMediaIdentity(roomId: String, sourceKey: String?) {
    if (!SessionState.isCurrent(roomId)) return
    val key = sourceKey?.takeIf { it.isNotBlank() && SessionState.hasMedia }
    val current = identity
    if (current?.sourceKey == key && (current == null || current.roomId == roomId)) return
    reset()
    identity = key?.let { Identity(roomId, it) }
    SessionService.onArtworkChanged(roomId)
  }

  fun onPlayback(roomId: String, progress: PlaybackProgress, frameReady: Boolean) {
    if (identity?.roomId != roomId) return
    if (policy.updatePlayback(progress, frameReady, SystemClock.elapsedRealtime())) scheduleCapture()
  }

  /** Reuses the target and capture deadline when playback samples report the same geometry. */
  fun requestWhileVisible(activity: Activity, videoRectInWindow: Rect, roomId: String, sourceKey: String) {
    val current = identity ?: return
    if (current.roomId != roomId || current.sourceKey != sourceKey ||
      !SessionState.isCurrent(roomId) || !SessionState.hasMedia) return
    if (videoRectInWindow.isEmpty) {
      onHidden(roomId)
      return
    }
    val previous = target
    val decor = activity.window.decorView
    if (previous != null && previous.activity.get() === activity && previous.rect == videoRectInWindow &&
      previous.windowWidth == decor.width && previous.windowHeight == decor.height) return
    generation++
    policy.targetChanged(SystemClock.elapsedRealtime())
    target = Target(WeakReference(activity), Rect(videoRectInWindow), decor.width, decor.height)
    scheduleCapture()
  }

  /** Keep the last good frame in the background, but discard any pending visible-window callback. */
  fun onHidden(roomId: String) {
    if (identity?.roomId != roomId || target == null) return
    generation++
    target = null
    scheduleCapture()
  }

  /** A room-qualified clear cannot erase artwork belonging to a newer room. */
  fun clear(roomId: String? = null) {
    if (roomId != null && identity?.roomId != roomId) return
    val previousRoom = identity?.roomId
    reset()
    if (previousRoom != null) SessionService.onArtworkChanged(previousRoom)
  }

  /** Service-side lifecycle guard, independent of whether a bridge callback was delivered. */
  fun syncSession() {
    val current = identity ?: return
    if (!SessionState.isCurrent(current.roomId) || !SessionState.hasMedia) reset()
  }

  fun snapshot(roomId: String): Snapshot {
    syncSession()
    return Snapshot(bitmap.takeIf { identity?.roomId == roomId }, revision)
  }

  private fun reset() {
    generation++
    revision++
    identity = null
    target = null
    // Published bitmaps may still be referenced by MediaSession/Notification; let GC own them.
    bitmap = null
    policy = ArtworkCapturePolicy(frameSettleMs = if (SessionState.mode == "site") 0L else REACT_FRAME_SETTLE_MS)
    scheduleCapture()
  }

  private fun scheduleCapture() {
    val deadline = if (target != null && !inFlight) policy.deadline() else null
    if (deadline == scheduledAt) return
    if (scheduledAt != null) handler.removeCallbacks(tick)
    scheduledAt = deadline
    if (deadline != null) handler.postDelayed(tick, (deadline - SystemClock.elapsedRealtime()).coerceAtLeast(0L))
  }

  private fun captureCurrent() {
    syncSession()
    val current = identity ?: return
    val destination = target ?: return
    val deadline = policy.deadline() ?: return
    val now = SystemClock.elapsedRealtime()
    if (now < deadline) {
      scheduleCapture()
      return
    }
    val activity = destination.activity.get()
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || activity == null || activity.isFinishing ||
      activity.isDestroyed || activity.isInPictureInPictureMode || !HeliWatchBridge.isRoomVisible()
    ) {
      onHidden(current.roomId)
      return
    }
    val decor = activity.window.decorView
    if (!decor.isAttachedToWindow || decor.windowVisibility != View.VISIBLE || !decor.isShown ||
      decor.width != destination.windowWidth || decor.height != destination.windowHeight
    ) {
      onHidden(current.roomId)
      return
    }
    val rect = Rect(destination.rect)
    // Never expand/clamp a bad rect to the whole window, which could expose chat or search.
    if (rect.isEmpty || rect.left < 0 || rect.top < 0 || rect.right > decor.width || rect.bottom > decor.height) {
      onHidden(current.roomId)
      return
    }
    val scale = minOf(1.0, MAX_EDGE.toDouble() / maxOf(rect.width(), rect.height()).toDouble())
    val width = (rect.width() * scale).roundToInt().coerceIn(1, MAX_EDGE)
    val height = (rect.height() * scale).roundToInt().coerceIn(1, MAX_EDGE)
    val capturedGeneration = generation
    val capturedIntent = policy.frameIntent
    val windowWidth = decor.width
    val windowHeight = decor.height
    var output: Bitmap? = null
    policy.started(now)
    try {
      val frame = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
      output = frame
      inFlight = true
      PixelCopy.request(activity.window, rect, frame, { result ->
        inFlight = false
        val owner = destination.activity.get()
        val ownerDecor = owner?.window?.decorView
        if (generation != capturedGeneration || identity != current ||
          !SessionState.isCurrent(current.roomId) || !SessionState.hasMedia ||
          owner == null || owner.isFinishing || owner.isDestroyed || owner.isInPictureInPictureMode ||
          !HeliWatchBridge.isRoomVisible() || ownerDecor == null || !ownerDecor.isAttachedToWindow ||
          !ownerDecor.isShown || ownerDecor.windowVisibility != View.VISIBLE ||
          ownerDecor.width != windowWidth || ownerDecor.height != windowHeight
        ) {
          frame.recycle()
          // A changed generation already supplies a new validated target. Otherwise stop until
          // the bridge supplies fresh geometry; an old rect can include chat after a resize.
          if (generation == capturedGeneration) onHidden(current.roomId)
        } else if (!policy.frameReady || capturedIntent != policy.frameIntent) {
          frame.recycle()
        } else if (result == PixelCopy.SUCCESS) {
          bitmap = frame
          revision++
          policy.succeeded(capturedIntent, SystemClock.elapsedRealtime())
          SessionService.onArtworkChanged(current.roomId)
          HeliWatchBridge.onArtworkFrame(current.roomId, frame)
        } else {
          frame.recycle()
          policy.failed(capturedIntent, SystemClock.elapsedRealtime())
        }
        scheduleCapture()
      }, handler)
    } catch (error: RuntimeException) {
      inFlight = false
      output?.recycle()
      Log.w(TAG, "Video artwork capture unavailable", error)
      policy.failed(capturedIntent, SystemClock.elapsedRealtime())
      scheduleCapture()
    } catch (error: OutOfMemoryError) {
      inFlight = false
      output?.recycle()
      Log.w(TAG, "Video artwork allocation unavailable", error)
      policy.failed(capturedIntent, SystemClock.elapsedRealtime(), allowRetry = false)
      scheduleCapture()
    }
  }
}
