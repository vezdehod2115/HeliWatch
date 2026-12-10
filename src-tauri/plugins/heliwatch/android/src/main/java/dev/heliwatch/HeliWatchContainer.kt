package dev.heliwatch

import android.content.Context
import android.graphics.Color
import android.graphics.Rect
import android.view.MotionEvent
import android.view.View
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout

/**
 * Контейнер WebView: плеер снизу, временный поиск поверх него, прозрачный React сверху.
 *
 * Обычный hit-test тут не работает: верхний WebView съедает все касания.
 * Поэтому контейнер сам на ACTION_DOWN выбирает цель по прямоугольникам из React
 * и фиксирует её на весь жест, включая все указатели.
 */
class HeliWatchContainer(
  context: Context,
  private var siteWebView: WebView,
  private val tauriWebView: WebView,
) : FrameLayout(context) {

  val tapRouter = WebViewTapRouter()
  var onTap: ((WebViewTapRouter.Target, Float, Float) -> Unit)? = null
  var onVideoLayout: (() -> Unit)? = null

  /** Physical window coordinates of the video, never the whole room or search page. */
  fun siteVideoRectInWindow(): Rect? {
    if (isBrowsing || isFullscreen) return null
    val bounds = if (pipMode) Rect(0, 0, width, height) else siteFrame?.let(::Rect) ?: return null
    val location = IntArray(2)
    getLocationInWindow(location)
    bounds.offset(location[0], location[1])
    return bounds.takeUnless { it.isEmpty }
  }

  private var gestureTarget: WebViewTapRouter.Target? = null
  private var browseWebView: WebView? = null
  private var fullscreenView: View? = null
  private var fullscreenCallback: WebChromeClient.CustomViewCallback? = null
  private val slopPx = 6f * resources.displayMetrics.density

  /** PiP: касания не маршрутизируются, окно разворачивает система. */
  private var pipMode = false
  private var siteFrame: Rect? = null

  val isFullscreen: Boolean
    get() = fullscreenView != null

  val hasSiteFrame: Boolean
    get() = siteFrame != null

  init {
    setBackgroundColor(Color.TRANSPARENT)
    // WebView'ы добавляет HeliWatchBridge.attach ПОСЛЕ removeView(tauriWebView):
    // на момент load() Tauri-WebView уже лежит в content-контейнере Activity,
    // и addView здесь падал бы с "The specified child already has a parent"
    // (JNI abort при вызове из Rust_onCreate).
  }

  /** Chromium's page visibility is independent of WebView.onResume()/resumeTimers().
   * Keep the room's renderers visible to Chromium while Android owns the hidden window.
   * In particular the React WebView owns the host's sockets and synchronization in site PiP.
   */
  override fun dispatchWindowVisibilityChanged(visibility: Int) {
    super.dispatchWindowVisibilityChanged(if (SessionState.roomActive) View.VISIBLE else visibility)
  }

  fun refreshPlaybackVisibility() {
    dispatchWindowVisibilityChanged(windowVisibility)
  }

  override fun dispatchTouchEvent(ev: MotionEvent): Boolean {
    // В PiP приложению касания не нужны: система сама показывает меню и
    // кнопку «развернуть», а случайный тап не должен уходить в сайт.
    if (pipMode) {
      return true
    }
    // В fullscreen всё получает системный слой видео.
    if (fullscreenView != null) {
      return super.dispatchTouchEvent(ev)
    }

    when (ev.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        val target = tapRouter.hitTest(ev.x, ev.y, slopPx)
        gestureTarget = target
        val scale = tapRouter.dpr.coerceAtLeast(0.5f)
        onTap?.invoke(target, ev.x / scale, ev.y / scale)
        if (target == WebViewTapRouter.Target.BLOCKED) {
          return true
        }
        val child = childFor(target) ?: return true
        child.requestFocus()
        dispatchToChild(child, ev)
        return true
      }

      MotionEvent.ACTION_MOVE,
      MotionEvent.ACTION_POINTER_DOWN,
      MotionEvent.ACTION_POINTER_UP -> {
        val target = gestureTarget ?: return super.dispatchTouchEvent(ev)
        if (target == WebViewTapRouter.Target.BLOCKED) {
          return true
        }
        childFor(target)?.let { dispatchToChild(it, ev) }
        return true
      }

      MotionEvent.ACTION_UP,
      MotionEvent.ACTION_CANCEL -> {
        val target = gestureTarget
        gestureTarget = null
        if (target == null) {
          return super.dispatchTouchEvent(ev)
        }
        if (target != WebViewTapRouter.Target.BLOCKED) {
          childFor(target)?.let { dispatchToChild(it, ev) }
        }
        return true
      }

      else -> return super.dispatchTouchEvent(ev)
    }
  }

  /** Keep both renderers drawable; React supplies a transparent site PiP layout itself. */
  fun setPipMode(on: Boolean) {
    pipMode = on
    gestureTarget = null
    updateSiteClip()
    siteWebView.visibility = View.VISIBLE
    tauriWebView.visibility = View.VISIBLE
    tauriWebView.alpha = 1f
  }

  val isBrowsing: Boolean get() = browseWebView != null

  /** Поиск перекрывает плеер, не меняя его видимость, размеры или WebView. */
  fun showBrowse(webView: WebView, topPx: Int): Boolean {
    val reactIndex = indexOfChild(tauriWebView)
    if (reactIndex < 0 || pipMode || isFullscreen || browseWebView != null) return false
    val params = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
    params.topMargin = topPx.coerceAtLeast(0)
    addView(webView, reactIndex, params)
    browseWebView = webView
    if (gestureTarget == WebViewTapRouter.Target.SITE) gestureTarget = WebViewTapRouter.Target.BLOCKED
    return true
  }

  fun hideBrowse(webView: WebView) {
    if (browseWebView !== webView) return
    if (gestureTarget == WebViewTapRouter.Target.SITE) gestureTarget = WebViewTapRouter.Target.BLOCKED
    browseWebView = null
    removeView(webView)
  }

  /** Keep the confirmed document and its media/iframe instances alive during handoff. */
  fun adoptBrowse(webView: WebView): Boolean {
    if (browseWebView !== webView || pipMode || isFullscreen) return false
    val old = siteWebView
    browseWebView = null
    siteWebView = webView
    gestureTarget = null
    webView.layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
    removeView(old)
    updateSiteClip()
    requestLayout()
    return true
  }

  /** Не даём WebView рисовать за пределами окна, даже если сайт переопределил CSS. */
  fun setSiteFrame(frame: Rect?) {
    siteFrame = frame
    updateSiteClip()
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    updateSiteClip()
    onVideoLayout?.invoke()
  }

  private fun updateSiteClip() {
    siteWebView.clipBounds = if (pipMode) null else siteFrame?.let { rect ->
      Rect(rect).apply {
        offset(-siteWebView.left, -siteWebView.top)
        if (!intersect(0, 0, siteWebView.width, siteWebView.height)) setEmpty()
      }
    }
  }

  private fun dispatchToChild(child: WebView, event: MotionEvent) {
    // Ручной dispatchTouchEvent обходит преобразование координат ViewGroup.
    val dx = (scrollX - child.left).toFloat()
    val dy = (scrollY - child.top).toFloat()
    event.offsetLocation(dx, dy)
    try {
      child.dispatchTouchEvent(event)
    } finally {
      event.offsetLocation(-dx, -dy)
    }
  }

  fun showFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
    if (fullscreenView != null) {
      callback.onCustomViewHidden()
      return
    }
    fullscreenView = view
    fullscreenCallback = callback
    siteWebView.visibility = View.VISIBLE
    tauriWebView.visibility = View.VISIBLE
    addView(
      view,
      LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT),
    )
    view.requestFocus()
  }

  fun hideFullscreen() {
    val view = fullscreenView ?: return
    val callback = fullscreenCallback
    fullscreenView = null
    fullscreenCallback = null
    removeView(view)
    siteWebView.visibility = View.VISIBLE
    tauriWebView.visibility = View.VISIBLE
    tauriWebView.alpha = 1f
    callback?.onCustomViewHidden()
  }

  fun destroy() {
    hideFullscreen()
    tapRouter.update(null)
  }

  private fun childFor(target: WebViewTapRouter.Target): WebView? = when (target) {
    WebViewTapRouter.Target.REACT -> tauriWebView
    WebViewTapRouter.Target.SITE -> browseWebView ?: siteWebView
    WebViewTapRouter.Target.BLOCKED -> null
  }
}
