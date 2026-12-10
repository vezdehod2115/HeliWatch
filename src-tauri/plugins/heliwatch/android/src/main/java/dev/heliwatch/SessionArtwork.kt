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
  private const val INTERVAL_MS = 12_000L
  private const val RETRY_MS = 1_000L
  private const val MAX_RETRIES = 2
  private const val MAX_EDGE = 512
  private val handler = Handler(Looper.getMainLooper())
  private var identity: Identity? = null
  private var target: Target? = null
  private var generation = 0L
  private var revision = 0L
  private var bitmap: Bitmap? = null
  // Remains set across clear/hide/identity changes until PixelCopy returns: never queue unbounded
  // destination bitmaps, and never recycle a destination that the native request may still write.
  private var inFlight = false
  private var lastAttemptAt: Long? = null
  private var lastFrameAt: Long? = null
  private var retries = 0
  private var retryPending = false
  private val tick = Runnable { captureCurrent() }

  fun onMediaIdentity(roomId: String, sourceKey: String?) {
    if (!SessionState.isCurrent(roomId)) return
    val next = sourceKey?.takeIf { it.isNotBlank() && SessionState.hasMedia }?.let { Identity(roomId, it) }
    if (identity == next) return
    reset()
    identity = next
    SessionService.onArtworkChanged(roomId)
  }

  /** Arms periodic capture; repeated calls with the same target do not reset the 12 second limit. */
  fun requestWhileVisible(activity: Activity, videoRectInWindow: Rect, roomId: String, sourceKey: String) {
    if (identity != Identity(roomId, sourceKey) || !SessionState.isCurrent(roomId) || !SessionState.hasMedia) return
    if (videoRectInWindow.isEmpty) {
      onHidden(roomId)
      return
    }
    val previous = target
    val decor = activity.window.decorView
    if (previous == null || previous.activity.get() !== activity || previous.rect != videoRectInWindow ||
      previous.windowWidth != decor.width || previous.windowHeight != decor.height
    ) {
      generation++
      retries = 0
      retryPending = false
    }
    target = Target(WeakReference(activity), Rect(videoRectInWindow), decor.width, decor.height)
    schedule(0L)
  }

  /** Keep the last good frame in the background, but discard any pending visible-window callback. */
  fun onHidden(roomId: String) {
    if (identity?.roomId != roomId) return
    generation++
    target = null
    retries = 0
    retryPending = false
    handler.removeCallbacks(tick)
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
    lastAttemptAt = null
    lastFrameAt = null
    retries = 0
    retryPending = false
    handler.removeCallbacks(tick)
  }

  private fun schedule(delayMs: Long) {
    handler.removeCallbacks(tick)
    if (target != null) handler.postDelayed(tick, delayMs.coerceAtLeast(0L))
  }

  private fun captureCurrent() {
    syncSession()
    val current = identity ?: return
    val destination = target ?: return
    if (inFlight) return // Its callback schedules the newest target, including after a generation change.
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
    val now = SystemClock.elapsedRealtime()
    val anchor = if (retryPending) lastAttemptAt else lastFrameAt ?: lastAttemptAt
    val wait = anchor?.let { (if (retryPending) RETRY_MS else INTERVAL_MS) - (now - it) } ?: 0L
    if (wait > 0L) {
      schedule(wait)
      return
    }
    val scale = minOf(1.0, MAX_EDGE.toDouble() / maxOf(rect.width(), rect.height()).toDouble())
    val width = (rect.width() * scale).roundToInt().coerceIn(1, MAX_EDGE)
    val height = (rect.height() * scale).roundToInt().coerceIn(1, MAX_EDGE)
    val capturedGeneration = generation
    val windowWidth = decor.width
    val windowHeight = decor.height
    var output: Bitmap? = null
    try {
      val frame = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
      output = frame
      inFlight = true
      lastAttemptAt = now
      PixelCopy.request(activity.window, rect, frame, { result ->
        inFlight = false
        val owner = destination.activity.get()
        if (generation != capturedGeneration || identity != current ||
          !SessionState.isCurrent(current.roomId) || !SessionState.hasMedia ||
          owner == null || owner.isFinishing || owner.isDestroyed || owner.isInPictureInPictureMode ||
          !HeliWatchBridge.isRoomVisible() || owner.window.decorView.windowVisibility != View.VISIBLE ||
          owner.window.decorView.width != windowWidth || owner.window.decorView.height != windowHeight
        ) {
          frame.recycle()
          // A changed generation already supplies a new validated target. Otherwise stop until
          // the bridge supplies fresh geometry; an old rect can include chat after a resize.
          if (generation == capturedGeneration) onHidden(current.roomId) else schedule(0L)
        } else if (result == PixelCopy.SUCCESS) {
          bitmap = frame
          revision++
          lastFrameAt = SystemClock.elapsedRealtime()
          retries = 0
          retryPending = false
          SessionService.onArtworkChanged(current.roomId)
          HeliWatchBridge.onArtworkFrame(current.roomId, frame)
          schedule(INTERVAL_MS)
        } else {
          frame.recycle()
          failedAttempt()
        }
      }, handler)
    } catch (error: RuntimeException) {
      inFlight = false
      output?.recycle()
      lastAttemptAt = now
      Log.w(TAG, "Video artwork capture unavailable", error)
      failedAttempt()
    } catch (error: OutOfMemoryError) {
      inFlight = false
      output?.recycle()
      lastAttemptAt = now
      Log.w(TAG, "Video artwork allocation unavailable", error)
      // Allocation pressure should not trigger the short retry burst.
      retries = MAX_RETRIES
      failedAttempt()
    }
  }

  private fun failedAttempt() {
    if (retries < MAX_RETRIES) {
      retries++
      retryPending = true
      schedule(RETRY_MS)
    } else {
      retries = 0
      retryPending = false
      // A failed burst starts a fresh normal interval, even with an older successful frame.
      lastFrameAt = null
      schedule(INTERVAL_MS)
    }
  }
}
