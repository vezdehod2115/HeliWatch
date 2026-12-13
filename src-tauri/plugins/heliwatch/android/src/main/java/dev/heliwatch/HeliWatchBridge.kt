package dev.heliwatch

import android.app.Activity
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Rect
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlin.math.ceil
import kotlin.math.floor
import androidx.lifecycle.Lifecycle
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import app.tauri.plugin.JSObject
import org.json.JSONObject
import org.json.JSONArray
import java.lang.ref.WeakReference

/**
 * Мост между Kotlin и React: второй WebView, тач-роутинг, события сайта.
 *
 * Объект живёт весь процесс: Activity пересоздаётся только при смене конфигурации,
 * а configChanges в манифесте это запрещает (WebView переживают поворот).
 */
object HeliWatchBridge {
  private const val TAG = "HeliWatch"
  private const val MAX_PENDING_EVENTS = 64
  private const val BACK_ARM_MS = 2000L
  private const val MAX_HOOK_LENGTH = 512 * 1024
  private const val BLANK_SITE_URL = "file:///android_asset/blank.html"

  // JavascriptInterface can still deliver events from the outgoing page while blank loads.
  @Volatile private var siteQuiescent = true

  private var activityRef: WeakReference<AppCompatActivity>? = null
  private var containerRef: HeliWatchContainer? = null
  private var siteRef: WebView? = null
  private val siteFrames = SiteFrameDelivery()
  private data class BrowsePage(
    val id: String,
    val view: WebView,
    var selected: JSONObject? = null,
    var selectedAt: Long = 0,
  )
  private var browsePage: BrowsePage? = null
  private var tauriRef: WebView? = null
  private var pluginRef: HeliWatchPlugin? = null

  /** PiP-контроллер создаётся вместе с контейнером (этап 4). */
  private var pipRef: PiPController? = null

  private var hookSource: String? = null
  private val frameHooks = mutableMapOf<WebView, ScriptHandler>()
  private var sitePlayer: JSONArray? = null
  private var lastVideoDiagnostic: JSONObject? = null
  private var ignoredPageMessages = 0
  private var handoffState = "idle"
  private var fileLauncher: ActivityResultLauncher<Intent>? = null
  private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
  private var backCallback: OnBackPressedCallback? = null
  private var backArmedUntil = 0L
  private var backCaptured = false
  private var artworkSource: String? = null
  private var siteCanvasTainted = false
  private val artworkViewport = ArtworkViewport<Rect>()
  private var roomFullscreen = false
  private var previousOrientation: Int? = null

  /**
   * Системный пикер файла/фото открыт. Activity уходит в onPause, но комнату и
   * видео это останавливать не должно: пользователь лишь выбирает картинку в чате.
   */
  private var fileChooserOpen = false

  private val deepLinkPattern = Regex("""^heliwatch://(?:r/)?(R[0-9A-Za-z]{12}|[0-9A-Za-z]{6})(?![0-9A-Za-z-])""", RegexOption.IGNORE_CASE)
  /** Этап 7: приглашение в друзья `heliwatch://f/<userId>` (base64url ключа). */
  private val friendLinkPattern = Regex("""heliwatch://f/([A-Za-z0-9_-]{60,200})""", RegexOption.IGNORE_CASE)

  private val mainHandler = Handler(Looper.getMainLooper())
  private val pendingEvents = ArrayDeque<JSObject>()

  /** Вызывается из MainActivity.onCreate: back-навигация и лаунчеры. */
  fun install(activity: AppCompatActivity) {
    Log.i(TAG, "install: begin")
    activityRef = WeakReference(activity)
    setupFileChooser(activity)
    setupBackHandling(activity)
    handleIntent(activity.intent)
    Log.i(TAG, "install: done")
  }

  /**
   * Ссылка heliwatch://r/<code>. Intent приходит и при холодном старте
   * (activity.intent), и при повторном открытии (MainActivity.onNewIntent).
   */
  fun handleIntent(intent: Intent?) {
    val raw = intent?.dataString ?: return
    if (!raw.startsWith("heliwatch://", ignoreCase = true)) {
      return
    }
    friendLinkPattern.find(raw)?.let { match ->
      emitEvent(JSObject().apply {
        put("t", "deeplink")
        put("friend", match.groupValues[1])
        put("url", raw)
      })
      return
    }
    val match = deepLinkPattern.find(raw) ?: return
    val code = match.groupValues[1].uppercase()
    emitEvent(JSObject().apply {
      put("t", "deeplink")
      put("code", code)
      put("url", raw)
    })
  }

  /** Вызывается из HeliWatchPlugin.load: Tauri-WebView уже на экране. */
  fun attach(activity: Activity, tauriWebView: WebView, plugin: HeliWatchPlugin) {
    Log.i(TAG, "attach: begin")
    pluginRef = plugin
    val host = activity as? AppCompatActivity ?: run {
      Log.w(TAG, "attach: activity не AppCompatActivity")
      return
    }
    activityRef = WeakReference(host)
    if (containerRef != null) {
      return
    }

    tauriRef = tauriWebView
    tauriWebView.settings.mediaPlaybackRequiresUserGesture = false
    transparent(tauriWebView)

    val site = SiteWebViewFactory.create(host, NativeBridge { onPageMessage(it) })
    siteRef = site

    val container = HeliWatchContainer(host, site, tauriWebView)
    container.onTap = { target, x, y -> emitTap(target, x, y) }
    container.onVideoLayout = { mainHandler.post { refreshArtwork() } }

    val parent: ViewGroup = (tauriWebView.parent as? ViewGroup)
      ?: (host.findViewById<ViewGroup>(android.R.id.content) ?: run {
        Log.w(TAG, "attach: не найден контейнер окна")
        return
      })
    val index = parent.indexOfChild(tauriWebView).coerceAtLeast(0)
    parent.removeView(tauriWebView)

    val params = FrameLayout.LayoutParams(
      FrameLayout.LayoutParams.MATCH_PARENT,
      FrameLayout.LayoutParams.MATCH_PARENT,
    )
    container.addView(site, FrameLayout.LayoutParams(params))
    container.addView(tauriWebView, FrameLayout.LayoutParams(params))
    parent.addView(
      container,
      index,
      FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT,
      ),
    )
    containerRef = container
    tauriWebView.isFocusable = true
    tauriWebView.isFocusableInTouchMode = true
    transparent(tauriWebView)

    pipRef = PiPController(host, container, { !fileChooserOpen }, ::preparePipPlayback, ::onPipModeChanged)
    TimerGuard.register(site, tauriWebView)

    // Пока React не прислал инжект, показываем прозрачную заглушку.
    site.loadDataWithBaseURL(
      null,
      "<html><body style=\"background:transparent\"></body></html>",
      "text/html",
      "utf-8",
      null,
    )
    if (hookSource != null) {
      injectHook(site)
    }
    flushPending()
    Log.i(TAG, "attach: container ready")
  }

  fun setHookSource(source: String) {
    if (source.isBlank() || source.length > MAX_HOOK_LENGTH) {
      emitError("site_init: некорректный размер инжекта")
      return
    }
    hookSource = source
    siteRef?.let { installFrameHook(it, false) }
    browsePage?.view?.let { installFrameHook(it, true) }
    siteRef?.let { injectHook(it) }
    browsePage?.view?.let { injectHook(it) }
    flushPending()
  }

  /** Document-start scripts also run inside cross-origin and dynamically added iframes. */
  fun installFrameHook(view: WebView, search: Boolean) {
    val source = hookSource ?: return
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
    frameHooks.remove(view)?.remove()
    frameHooks[view] = WebViewCompat.addDocumentStartJavaScript(
      view,
      "if(window!==window.top){window.__heliwatchSearch=$search;\n$source\n}",
      setOf("*"),
    )
  }

  fun removeFrameHook(view: WebView) {
    frameHooks.remove(view)?.remove()
  }

  fun loadUrl(rawUrl: String, browseId: String?, startBrowse: Boolean, player: JSONArray? = null, adoptBrowseId: String? = null): Boolean {
    val url = rawUrl.trim()
    val scheme = Uri.parse(url).scheme?.lowercase()
    if (browseId != null) {
      if ((scheme != "http" && scheme != "https") || browseId.isBlank() || browseId.length > 64) return false
      if (startBrowse && browsePage?.id != browseId && !beginBrowse(browseId)) return false
      val page = browsePage?.takeIf { it.id == browseId } ?: return false
      page.view.loadUrl(url)
      return true
    }
    if (scheme != "https" && scheme != "http" && scheme != "file") {
      emitError("Неподдерживаемый адрес: $url")
      return false
    }
    if (adoptBrowseId != null) return adoptBrowse(adoptBrowseId, url, player)
    val site = siteRef ?: return false
    if (player != null && (player.length() > 4 || (0 until player.length()).any { index ->
      val entry = player.optJSONObject(index)
      val frameUrl = entry?.optString("url").orEmpty()
      entry == null || frameUrl.length > 512 || Uri.parse(frameUrl).scheme !in setOf("http", "https") ||
        entry.optInt("index", -1) !in 0..127
    })) return false
    sitePlayer = player
    siteQuiescent = url == BLANK_SITE_URL
    handoffState = "load"
    lastVideoDiagnostic = null
    resetSitePlayback()
    site.loadUrl(url)
    return true
  }

  private fun beginBrowse(id: String): Boolean {
    val activity = activityRef?.get() ?: return false
    val container = containerRef ?: return false
    if (!SessionState.roomActive || SessionState.mode != "site" ||
      activity.isInPictureInPictureMode || activity.isFinishing || activity.isDestroyed) return false
    closeBrowsePage()
    lateinit var view: WebView
    view = SiteWebViewFactory.create(activity, NativeBridge { message ->
      if (view === siteRef) onPageMessage(message)
      else if (browsePage?.view === view) onPageMessage(message, id)
    }, search = true)
    if (!container.showBrowse(view, statusBarHeight())) {
      removeFrameHook(view)
      view.destroy()
      return false
    }
    browsePage = BrowsePage(id, view)
    SessionState.roomId?.let { SessionArtwork.onHidden(it) }
    return true
  }

  /** JSON key order can change while passing through Tauri's native transport. */
  internal fun sameSitePlayer(left: JSONArray?, right: JSONArray?): Boolean {
    if (left == null || right == null) return left == null && right == null
    if (left.length() != right.length()) return false
    return (0 until left.length()).all { index ->
      val a = left.optJSONObject(index) ?: return@all false
      val b = right.optJSONObject(index) ?: return@all false
      a.optString("url") == b.optString("url") && a.optInt("index", -1) == b.optInt("index", -1)
    }
  }

  private fun adoptBrowse(id: String, url: String, player: JSONArray?): Boolean {
    val page = browsePage?.takeIf { it.id == id } ?: return false
    val selected = page.selected ?: return false
    if (!SessionState.roomActive || SessionState.mode != "site" ||
      SystemClock.elapsedRealtime() - page.selectedAt > 2_000 ||
      selected.optString("href") != url || page.view.url != url ||
      !sameSitePlayer(selected.optJSONArray("player"), player)) return false
    val old = siteRef ?: return false
    val view = page.view
    val container = containerRef ?: return false
    if (!container.adoptBrowse(view)) return false
    browsePage = null
    siteRef = view
    sitePlayer = player
    siteQuiescent = false
    handoffState = "adopting"
    lastVideoDiagnostic = null
    siteFrames.beginDocument()
    resetSitePlayback()
    (view as? PlaybackWebView)?.roomPlayback = true
    view.settings.mediaPlaybackRequiresUserGesture = false
    view.settings.allowFileAccess = true
    view.settings.allowContentAccess = true
    view.webViewClient = SiteWebViewClient(false)
    view.webChromeClient = SiteChromeClient(false)
    view.setBackgroundColor(Color.TRANSPARENT)
    if (WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) WebViewCompat.setAudioMuted(view, false)
    installFrameHook(view, false)
    tauriRef?.let { TimerGuard.register(view, it) }
    old.stopLoading()
    old.removeJavascriptInterface("HeliNative")
    removeFrameHook(old)
    old.destroy()
    val document = siteFrames.document
    val command = JSONObject().put("cmd", "adoptPlayback").put("document", document)
      .put("player", player ?: JSONObject.NULL)
    emitNav(view, url, loading = false)
    view.evaluateJavascript("window.__heliwatch&&window.__heliwatch.apply($command);") { result ->
      if (view !== siteRef || document != siteFrames.document) return@evaluateJavascript
      if (result != "true") {
        handoffState = "adopt-failed"
        emitError("Не удалось передать выбранный плеер в комнату")
        return@evaluateJavascript
      }
      handoffState = "adopted"
      view.evaluateJavascript("window.__heliwatchFrameDocument=$document;", null)
      siteFrames.markReady(document)
      applySiteWindow(view)
      sampleSitePlayback()
      refreshArtwork()
    }
    return true
  }

  private fun closeBrowsePage(id: String? = null) {
    val page = browsePage ?: return
    if (id != null && page.id != id) return
    browsePage = null
    containerRef?.hideBrowse(page.view)
    page.view.stopLoading()
    page.view.removeJavascriptInterface("HeliNative")
    removeFrameHook(page.view)
    page.view.destroy()
    refreshArtwork()
  }

  /** The lower WebView survives React routes, so hiding it does not stop its media. */
  private fun closeSitePage() {
    sitePlayer = null
    resetSitePlayback()
    siteFrames.reset()
    val site = siteRef ?: return
    containerRef?.setSiteFrame(null)
    if (siteQuiescent) return
    siteQuiescent = true
    site.stopLoading()
    // Pause immediately; navigating away also stops iframe/Web Audio players outside this DOM.
    site.evaluateJavascript(
      "document.querySelectorAll('audio,video').forEach(function(media){media.pause();});",
      null,
    )
    // Drop stale video/title state even before Chromium commits the blank page.
    emitNav(site, BLANK_SITE_URL, loading = true)
    site.loadUrl(BLANK_SITE_URL)
  }

  fun navigate(action: String, browseId: String?) {
    if (browseId != null) {
      if (action == "browse-close") closeBrowsePage(browseId)
      else if (action == "back") browsePage?.takeIf { it.id == browseId }?.view?.let {
        if (it.canGoBack()) it.goBack()
      }
      return
    }
    if (action == "video-fullscreen-on" || action == "video-fullscreen-off") {
      roomFullscreen = action == "video-fullscreen-on"
      updateFullscreenUi()
      return
    }
    // React открыл панель (чат/эмодзи/фото): системный back сначала закрывает её.
    if (action == "back-capture-on") {
      backCaptured = true
      return
    }
    if (action == "back-capture-off") {
      backCaptured = false
      return
    }
    val site = siteRef ?: return
    if (siteQuiescent) return
    when (action) {
      "back" -> if (site.canGoBack()) site.goBack()
      "forward" -> if (site.canGoForward()) site.goForward()
      "reload" -> site.reload()
      "stop" -> site.stopLoading()
      else -> Log.w(TAG, "navigate: неизвестное действие $action")
    }
  }

  private fun isFullscreen() = (roomFullscreen && SessionState.roomActive) || containerRef?.isFullscreen == true

  private fun updateFullscreenUi() {
    val activity = activityRef?.get() ?: return
    if (activity.isInPictureInPictureMode || activity.isFinishing || activity.isDestroyed) return
    val window = activity.window
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    val bars = WindowInsetsCompat.Type.systemBars()
    if (isFullscreen()) {
      controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
      controller.hide(bars)
    } else {
      controller.show(bars)
    }
    updateFullscreenOrientation()
  }

  private fun updateFullscreenOrientation() {
    val activity = activityRef?.get() ?: return
    if (activity.isInPictureInPictureMode || activity.isFinishing || activity.isDestroyed) return
    val orientation = if (isFullscreen() && !activity.isInMultiWindowMode) {
      when (SessionState.videoShape()) {
        VideoShape.LANDSCAPE -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        VideoShape.PORTRAIT -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
        VideoShape.UNCONSTRAINED -> ActivityInfo.SCREEN_ORIENTATION_FULL_SENSOR
      }
    } else null
    // A requested orientation is scoped to fullscreen; preserve Android's normal rotation setting outside it.
    val requested = orientation ?: previousOrientation ?: return
    runCatching {
      if (orientation != null && previousOrientation == null) previousOrientation = activity.requestedOrientation
      if (activity.requestedOrientation != requested) activity.requestedOrientation = requested
      if (orientation == null) previousOrientation = null
    }.onFailure { Log.w(TAG, "setRequestedOrientation", it) }
  }

  private fun statusBarHeight(): Int {
    val activity = activityRef?.get() ?: return 0
    val resId = activity.resources.getIdentifier("status_bar_height", "dimen", "android")
    if (resId > 0) {
      val height = runCatching { activity.resources.getDimensionPixelSize(resId) }
        .getOrDefault(0)
      if (height > 0) {
        return height
      }
    }
    val insets = activity.window?.decorView?.rootWindowInsets ?: return 0
    @Suppress("DEPRECATION")
    return insets.systemWindowInsetTop
  }

  fun runPageCommand(cmd: JSObject?, browseId: String?) {
    if (cmd == null) return
    val name = cmd.optString("cmd")
    val target = if (browseId != null) {
      // У поискового окна только явное подтверждение. Управление и рамка — у плеера.
      if (name != "confirmSelection") return
      browsePage?.takeIf { it.id == browseId }?.view ?: return
    } else {
      if (name == "confirmSelection" || name == "setBrowse") return
      siteRef ?: return
    }
    if (name == "setWindow") {
      val clip = if (cmd.optBoolean("on")) siteFrame(cmd, target) ?: return else null
      siteFrames.desired = cmd.toString()
      containerRef?.setSiteFrame(clip)
      refreshArtwork()
      applySiteWindow(target)
      return
    }
    val json = cmd.toString()
    val script =
      "(function(){try{return !!(window.__heliwatch&&window.__heliwatch.apply($json));}catch(e){return false;}})();"
    target.evaluateJavascript(script, null)
  }

  private fun applySiteWindow(site: WebView) {
    val cmd = siteFrames.readyCommand ?: return
    if (siteQuiescent) return
    val document = siteFrames.document
    // An evaluate queued before navigation must not apply to a different document's hook.
    val script = "window.__heliwatchFrameDocument===$document&&window.__heliwatch.apply($cmd);"
    site.evaluateJavascript(script, null)
  }

  private fun siteFrame(cmd: JSONObject, site: WebView): Rect? {
    val x = cmd.optDouble("x")
    val y = cmd.optDouble("y")
    val w = cmd.optDouble("w")
    val h = cmd.optDouble("h")
    if (!x.isFinite() || !y.isFinite() || !w.isFinite() || !h.isFinite() || w <= 0 || h <= 0) return null
    val dpr = cmd.optDouble("dpr").takeIf { it.isFinite() && it in 0.5..8.0 }
      ?: site.resources.displayMetrics.density.toDouble()
    return Rect(
      ceil(x * dpr).toInt(), ceil(y * dpr).toInt(),
      floor((x + w) * dpr).toInt(), floor((y + h) * dpr).toInt(),
    )
  }

  fun updateRegions(payload: JSObject?) {
    val container = containerRef ?: return
    container.tapRouter.update(payload)
    val preview = payload?.optJSONObject("preview")
    val previewMode = if (preview?.optBoolean("site") == true) "site" else SessionState.mode.takeIf { it != "site" }
    val rect = if (preview != null && previewMode == SessionState.mode) {
      val view = tauriRef
      val rect = view?.let { siteFrame(preview, it) }
      if (rect != null) {
        val location = IntArray(2)
        view.getLocationInWindow(location)
        rect.offset(location[0], location[1])
      }
      rect
    } else null
    artworkViewport.update(SessionState.mode, rect)
    refreshArtwork()
  }

  fun info(): JSObject {
    val site = siteRef
    return JSObject().apply {
      put("url", site?.url ?: "")
      put("title", site?.title ?: "")
      put("canGoBack", site?.canGoBack() ?: false)
      put("canGoForward", site?.canGoForward() ?: false)
      put("hookReady", hookSource != null)
      put("fullscreen", containerRef?.isFullscreen ?: false)
      put("diagnostics", JSONObject().apply {
        put("webView", WebView.getCurrentWebViewPackage()?.versionName ?: "unknown")
        put("document", siteFrames.document)
        put("hookReady", siteFrames.ready)
        put("handoff", handoffState)
        put("ignoredMessages", ignoredPageMessages)
        put("video", lastVideoDiagnostic ?: JSONObject.NULL)
      })
    }
  }

  private fun isCurrentSite(view: WebView) = view === siteRef || view === browsePage?.view
  private fun isBlankSite(view: WebView) = view === siteRef && siteQuiescent

  fun onPageStarted(webView: WebView, url: String?) {
    if (!isCurrentSite(webView) || (isBlankSite(webView) && url != BLANK_SITE_URL)) return
    if (webView === siteRef) {
      siteFrames.beginDocument()
      resetSitePlayback()
    } else browsePage?.takeIf { it.view === webView }?.selected = null
    emitNav(webView, url, loading = true)
  }

  fun onPageCommitVisible(webView: WebView, url: String?) {
    if (!isCurrentSite(webView) || (isBlankSite(webView) && url != BLANK_SITE_URL)) return
    injectHook(webView)
  }

  fun onPageFinished(webView: WebView, url: String?) {
    if (!isCurrentSite(webView)) return
    if (isBlankSite(webView)) {
      if (url != BLANK_SITE_URL) return
      // Clear history after the blank navigation, so Back cannot resurrect the old player.
      webView.clearHistory()
    }
    emitNav(webView, url, loading = false)
    injectHook(webView)
  }

  fun onTitle(webView: WebView, title: String?) {
    if (!isCurrentSite(webView) || isBlankSite(webView) || title.isNullOrBlank()) return
    emitSiteEvent(webView, JSObject().apply {
      put("t", "nav")
      put("url", webView.url ?: "")
      put("title", title)
      put("canGoBack", webView.canGoBack())
      put("canGoForward", webView.canGoForward())
      put("loading", false)
    })
  }

  fun onPageError(webView: WebView, message: String?, failedUrl: Uri, code: Int) {
    if (!isCurrentSite(webView) || isBlankSite(webView)) return
    emitSiteEvent(webView, JSObject().apply {
      put("t", "error")
      put("message", "Страница не загрузилась: ${message ?: "неизвестная ошибка"}")
      put("pageLoad", true)
      put("errorCode", code)
      put("url", failedUrl.buildUpon().clearQuery().fragment(null).build().toString())
    })
  }

  fun openExternal(uri: Uri): Boolean {
    val activity = activityRef?.get()
    if (activity == null) {
      emitError(ExternalNavigation.OPEN_ERROR)
      return false
    }
    return ExternalNavigation.open(uri, { activity.startActivity(it) }, ::emitError)
  }

  // ---------- WebChromeClient: файлы, fullscreen, разрешения ----------

  fun showFileChooser(
    callback: ValueCallback<Array<Uri>>,
    params: WebChromeClient.FileChooserParams,
  ): Boolean {
    val launcher = fileLauncher ?: return false
    cancelPendingFileChooser()
    // Пикер — не уход из комнаты: помечаем onPause как «выбор фото/файла»,
    // чтобы не усыплять сайт и не терять воспроизведение.
    fileChooserOpen = true
    SessionState.roomId?.let { SessionArtwork.onHidden(it) }
    pipRef?.apply()
    pendingFileCallback = callback
    val intent = try {
      params.createIntent()
    } catch (error: Exception) {
      Log.w(TAG, "file chooser intent", error)
      null
    }
    if (intent == null) {
      pendingFileCallback = null
      fileChooserOpen = false
      pipRef?.apply()
      return false
    }
    return try {
      launcher.launch(intent)
      true
    } catch (error: Exception) {
      pendingFileCallback = null
      fileChooserOpen = false
      pipRef?.apply()
      emitError("Не удалось открыть выбор файла: ${error.message}")
      false
    }
  }

  fun onFileChooserResult(resultCode: Int, data: Intent?) {
    val callback = pendingFileCallback
    pendingFileCallback = null
    fileChooserOpen = false
    pipRef?.apply()
    if (callback == null) {
      return
    }
    val uris = try {
      WebChromeClient.FileChooserParams.parseResult(resultCode, data)
    } catch (error: Exception) {
      Log.w(TAG, "file chooser result", error)
      null
    }
    callback.onReceiveValue(uris)
  }

  fun showFullscreen(view: View, callback: WebChromeClient.CustomViewCallback) {
    val container = containerRef
    if (siteQuiescent || container == null || container.isBrowsing ||
      activityRef?.get()?.isInPictureInPictureMode == true) {
      callback.onCustomViewHidden()
      return
    }
    if (SessionState.roomActive && SessionState.mode == "site") {
      // A temporarily missing clip (navigation/rotation) isn't a reason to cover React with a custom view.
      val document = siteFrames.document
      val roomId = SessionState.roomId
      callback.onCustomViewHidden()
      if (siteFrames.ready && container.hasSiteFrame) {
        mainHandler.post {
          if (!siteQuiescent && containerRef === container && !container.isBrowsing && container.hasSiteFrame &&
            siteFrames.ready && siteFrames.document == document && SessionState.roomId == roomId &&
            activityRef?.get()?.isInPictureInPictureMode != true) {
            pluginRef?.takeIf { it.hasSiteListener() }?.trigger(
              HeliWatchPlugin.EVENT, JSObject().put("t", "room-fullscreen"),
            )
          }
        }
      }
      return
    }
    container.showFullscreen(view, callback)
    updateFullscreenUi()
    emitEvent(JSObject().apply {
      put("t", "fullscreen")
      put("on", true)
    })
  }

  fun hideFullscreen() {
    val container = containerRef?.takeIf { it.isFullscreen } ?: return
    container.hideFullscreen()
    updateFullscreenUi()
    emitEvent(JSObject().apply {
      put("t", "fullscreen")
      put("on", false)
    })
  }

  fun onActivityPauseBeforeSuper() {
    if (SessionState.roomActive) prepareBackgroundPlayback()
    pipRef?.onActivityPausing()
  }

  private fun prepareBackgroundPlayback() {
    if (!SessionState.hasMedia) return
    val script = if (SessionState.mode == "site") {
      "window.__heliwatch && window.__heliwatch.prepareBackgroundPlayback();"
    } else {
      "window.__heliwatchPipPlayback && window.__heliwatchPipPlayback.prepareBackground(" +
        "document.querySelector('.hw-app--room .hw-mid video.hw-video'));"
    }
    val view = if (SessionState.mode == "site") siteRef else tauriRef
    view?.evaluateJavascript(script, null)
  }

  fun onActivityPause() {
    TimerGuard.setForeground(false)
    // While a room is active, keep both WebViews running, including during the file chooser.
    if (!TimerGuard.keepAlive()) siteRef?.onPause()
    if (!fileChooserOpen) {
      runCatching { CookieManager.getInstance().flush() }
      // Этап 7: парная комната друзей закрывается, когда приложение ушло в фон.
      emitEvent(JSObject().apply {
        put("t", "app-state")
        put("active", false)
      })
    }
  }

  /** WryActivity.onPause() pauses its WebView; keep it awake while a room is active. */
  fun onActivityPauseAfterSuper() {
    TimerGuard.keepAlive()
  }

  fun onActivityStopAfterSuper() {
    SessionState.roomId?.let { SessionArtwork.onHidden(it) }
    if (SessionState.roomActive) {
      TimerGuard.keepAlive()
    }
  }

  fun onActivityResume() {
    TimerGuard.setForeground(true)
    val endBackground = "window.__heliwatchPipPlayback && window.__heliwatchPipPlayback.endBackground();"
    siteRef?.evaluateJavascript("window.__heliwatch && window.__heliwatch.endBackgroundPlayback();", null)
    tauriRef?.evaluateJavascript(endBackground, null)
    refreshArtwork()
    siteRef?.onResume()
    updateFullscreenUi()
    pipRef?.apply()
    // Do not resume based on onPause/onResume: that would undo a user/remote pause
    // or Chromium's own response to a loss of audio focus.
    activityRef?.get()?.applicationContext?.let { context ->
      SessionService.sync(context, retry = true)?.let(::onServiceError)
    }
    emitEvent(JSObject().apply {
      put("t", "app-state")
      put("active", true)
    })
  }

  /** После super.onStop(): WebView не должны замирать, пока комната активна. */
  fun onActivityStop() {
    TimerGuard.setForeground(false)
    TimerGuard.keepAlive()
  }

  // ---------- PiP (этап 4) ----------

  fun updatePip(state: JSObject?) {
    if (state == null || !isRoomSnapshot(state)) return
    SessionState.updatePip(
      state.optInt("videoWidth", -1).takeIf { it >= 0 && SessionState.mode != "site" },
      state.optInt("videoHeight", -1).takeIf { it >= 0 && SessionState.mode != "site" },
      state.booleanOrNull("pipEnabled"),
    )
    pipRef?.apply()
  }

  fun enterPip(reply: (JSObject) -> Unit) {
    val controller = pipRef
    if (controller == null) {
      reply(JSObject().put("ok", false).put("error", "PiP недоступен: контейнер ещё не готов"))
      return
    }
    val roomId = SessionState.roomId
    var replied = false
    val enter = Runnable {
      if (replied) return@Runnable
      replied = true
      val result = JSObject()
      if (controller !== pipRef || roomId != SessionState.roomId) {
        result.put("ok", false).put("error", "Комната уже закрыта")
      } else {
        result.put("ok", controller.enter())
        controller.lastError?.let { result.put("error", it) }
      }
      reply(result)
    }
    if (!controller.supported || controller.isInPip || !SessionState.hasMedia || !SessionState.pipEnabled) {
      enter.run()
      return
    }
    // A button press can wait for the renderer to capture play intent before Android resizes it.
    // The OS Home gesture cannot wait, so the Activity hooks still arm the guard there.
    mainHandler.postDelayed(enter, 250L)
    preparePipPlayback {
      mainHandler.removeCallbacks(enter)
      enter.run()
    }
  }

  /** MainActivity.onUserLeaveHint: на Android 11 и ниже PiP входит отсюда. */
  fun onUserLeaveHint() {
    pipRef?.onUserLeaveHint()
  }

  /** MainActivity.onPictureInPictureModeChanged. */
  fun onPictureInPictureModeChanged(inPip: Boolean) {
    pipRef?.onModeChanged(inPip)
  }

  private fun preparePipPlayback() = preparePipPlayback(null)

  private fun preparePipPlayback(onReady: (() -> Unit)?) {
    val siteMode = SessionState.mode == "site"
    val webView = if (siteMode) siteRef else tauriRef
    if (!SessionState.hasMedia || webView == null) {
      onReady?.invoke()
      return
    }
    val script = if (siteMode) {
      "window.__heliwatch && window.__heliwatch.preparePipPlayback();"
    } else {
      "window.__heliwatchPipPlayback && window.__heliwatchPipPlayback.prepare(" +
        "document.querySelector('.hw-app--room .hw-mid video.hw-video'));"
    }
    runCatching { webView.evaluateJavascript(script, onReady?.let { ready -> ValueCallback { ready() } }) }
      .onFailure {
        Log.w(TAG, "preparePiPPlayback", it)
        onReady?.invoke()
      }
  }

  private fun resetPipPlayback(reportPause: Boolean) {
    val script = "window.__heliwatchPipPlayback && window.__heliwatchPipPlayback.reset($reportPause);"
    siteRef?.evaluateJavascript("window.__heliwatch && window.__heliwatch.resetPipPlayback($reportPause);", null)
    tauriRef?.evaluateJavascript(script, null)
  }

  private fun onPipModeChanged(inPip: Boolean) {
    if (inPip && !SessionState.roomActive) {
      // Android can finish its transition after the user has already left the room.
      pipRef?.exit()
      return
    }
    if (inPip) {
      closeBrowsePage()
      TimerGuard.keepAlive()
      // Some Android versions deliver this callback before onPause.
      preparePipPlayback()
    }
    // The site WebView owns the video in site mode; React owns it for files and streams.
    val siteMode = SessionState.mode == "site"
    containerRef?.setPipMode(inPip)
    setSitePipClass(inPip)
    mainHandler.post { refreshArtwork() }
    if (inPip) {
      val webView = if (siteMode) siteRef else tauriRef
      val script = if (siteMode) "window.__heliwatch && window.__heliwatch.enterPipPlayback();"
        else "window.__heliwatchPipPlayback && window.__heliwatchPipPlayback.enter();"
      webView?.evaluateJavascript(script, null)
    } else {
      resetPipPlayback(reportPause = true)
      updateFullscreenUi()
    }
    emitEvent(JSObject().apply {
      put("t", "pip-mode")
      put("on", inPip)
    })
  }

  private fun setSitePipClass(on: Boolean) {
    // page-hook добавляет класс hw-pip и стиль, скрывающий чужие контролы.
    val flag = if (on) "true" else "false"
    val script =
      "(function(){try{if(window.__heliwatch&&typeof window.__heliwatch.setPip==='function')" +
        "return window.__heliwatch.setPip($flag);" +
        "document.documentElement.classList.${if (on) "add" else "remove"}('hw-pip');" +
        "return true;}catch(e){return false;}})();"
    siteRef?.evaluateJavascript(script, null)
  }

  // ---------- Комната в фоне: сервис, уведомление, экран ----------

  fun startSession(activity: Activity, state: JSObject?): JSObject {
    val context = activity.applicationContext
    val code = state?.optString("code")?.trim().orEmpty()
    val error = if (state == null || code.isBlank() || code.length > 64 || state.booleanOrNull("roomActive") == false) {
      "Сначала войдите в комнату"
    } else {
      if (SessionState.roomActive && SessionState.code != code) stopSession()
      SessionState.begin(code)
      applySessionState(state)
      sampleSitePlayback()
      containerRef?.refreshPlaybackVisibility()
      if (isFullscreen()) updateFullscreenUi()
      pipRef?.apply()
      SessionService.sync(context, retry = true)
    }
    return JSObject().apply {
      put("ok", error == null)
      if (error != null) put("error", error)
      // Only the runtime permission for ordinary notifications; media sessions are exempt.
      put("notifications", HeliWatchPermissions.hasNotifications(context))
    }
  }

  fun updateSession(state: JSObject?) {
    if (state == null || !isRoomSnapshot(state)) return
    if (state.booleanOrNull("roomActive") == false) {
      stopSession()
      return
    }
    applySessionState(state)
    if (isFullscreen()) updateFullscreenOrientation()
    pipRef?.apply()
    activityRef?.get()?.applicationContext?.let { context ->
      SessionService.sync(context)?.let(::onServiceError)
    }
  }

  fun stopSession(code: String? = null) {
    // An abandoned join can already have navigated the site but not started a native session.
    if (code != null && SessionState.roomActive && SessionState.code != code.trim()) return
    roomFullscreen = false
    resetPipPlayback(reportPause = false)
    closeBrowsePage()
    closeSitePage()
    SessionArtwork.clear()
    artworkSource = null
    artworkViewport.reset()
    SessionState.reset()
    containerRef?.refreshPlaybackVisibility()
    activityRef?.get()?.applicationContext?.let { SessionService.sync(it) }
    // Disable auto-entry and actions on all supported Android versions before dismissing PiP.
    pipRef?.apply()
    pipRef?.exit()
    setKeepScreenOn(false)
    setSitePipClass(false)
    if (containerRef?.isFullscreen == true) hideFullscreen() else updateFullscreenUi()
  }

  internal fun isRoomVisible(): Boolean {
    val activity = activityRef?.get() ?: return false
    return !activity.isFinishing && !activity.isDestroyed &&
      (activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) || activity.isInPictureInPictureMode)
  }

  fun setKeepScreenOn(on: Boolean) {
    val activity = activityRef?.get() ?: return
    runCatching {
      if (on) {
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      } else {
        activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }.onFailure { Log.w(TAG, "FLAG_KEEP_SCREEN_ON", it) }
  }

  fun sessionInfo(): JSObject {
    val context = activityRef?.get()
    val pipSupported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      context?.packageManager?.hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE) == true
    return JSObject().apply {
      put("pipSupported", pipSupported)
      put("inPip", pipRef?.isInPip ?: false)
      put("notifications", context != null && HeliWatchPermissions.hasNotifications(context))
      put("mic", context != null && HeliWatchPermissions.hasAudio(context))
      put("serviceRunning", SessionService.isRunning)
      put("mediaSessionActive", SessionService.mediaSessionActive)
      put("roomActive", SessionState.roomActive)
      put("sdk", Build.VERSION.SDK_INT)
    }
  }

  /** System events target a specific room and must never be queued into the next one. */
  internal fun onMediaAction(action: String, source: String, roomId: String) {
    if (!SessionState.isCurrent(roomId)) return
    when (action) {
      MediaActionReceiver.ACTION_PLAY, MediaActionReceiver.ACTION_PAUSE -> if (!SessionState.canControl) return
      MediaActionReceiver.ACTION_MIC -> {
        val context = activityRef?.get() ?: return
        if (!HeliWatchPermissions.hasAudio(context)) return
        if (!SessionState.micOn && !isRoomVisible() && !SessionService.hasMicrophoneType) {
          onServiceError("Чтобы включить микрофон в фоне, сначала откройте HeliWatch")
          return
        }
      }
      MediaActionReceiver.ACTION_LEAVE -> Unit
      else -> return
    }
    emitMediaAction(action, source)
  }

  internal fun onMediaSeek(positionMs: Long, roomId: String) {
    if (!SessionState.isCurrent(roomId) || !SessionState.canSeek) return
    emitMediaAction(
      MediaActionReceiver.ACTION_SEEK,
      MediaActionReceiver.SOURCE_MEDIA_SESSION,
      positionMs.coerceIn(0L, SessionState.playback.durationMs),
    )
  }

  private fun emitMediaAction(action: String, source: String, positionMs: Long? = null) {
    val plugin = pluginRef ?: return
    if (!plugin.hasSiteListener()) return
    val event = JSObject().apply {
      put("t", "pip-action")
      put("action", action)
      put("source", source)
      put("code", SessionState.code)
      if (positionMs != null) put("position", positionMs)
    }
    plugin.trigger(HeliWatchPlugin.EVENT, event)
  }

  internal fun onServiceError(message: String) = emitError(message)

  private fun isRoomSnapshot(state: JSObject): Boolean = SessionState.roomActive &&
    (!state.has("code") || state.optString("code").trim() == SessionState.code)

  private fun JSObject.booleanOrNull(key: String): Boolean? = opt(key) as? Boolean

  // `positionMs`/`durationMs` are canonical. Accept the early seconds payload as a fallback only.
  private fun JSObject.timeMs(key: String): Long? {
    val ms = if (has("${key}Ms")) optDouble("${key}Ms") else optDouble(key) * 1_000.0
    return ms.takeIf { it.isFinite() && it >= 0 }?.toLong()
  }

  private fun applySessionState(state: JSObject) {
    val mode = state.getString("mode", null)?.takeIf { it == "local" || it == "stream" || it == "site" }
      ?: SessionState.mode
    val modeChanged = mode != SessionState.mode
    if (modeChanged) {
      artworkViewport.reset()
      artworkSource = null
      SessionArtwork.clear()
    }
    // React owns room preferences and local/stream playback. Site playback comes directly from its hook.
    val reactPlayback = mode != "site"
    SessionState.update(
      nowMs = SystemClock.elapsedRealtime(),
      title = state.getString("title", null),
      mode = mode,
      playing = state.booleanOrNull("playing").takeIf { reactPlayback },
      voiceActive = state.booleanOrNull("voiceActive"),
      micOn = state.booleanOrNull("micOn"),
      width = state.optInt("videoWidth", -1).takeIf { it >= 0 && reactPlayback },
      height = state.optInt("videoHeight", -1).takeIf { it >= 0 && reactPlayback },
      pipEnabled = state.booleanOrNull("pipEnabled"),
      positionMs = state.timeMs("position").takeIf { reactPlayback },
      durationMs = state.timeMs("duration").takeIf { reactPlayback },
      playbackRate = state.optDouble("playbackRate").takeIf { it.isFinite() && reactPlayback },
      hasMedia = state.booleanOrNull("hasMedia").takeIf { reactPlayback },
      canControl = state.booleanOrNull("canControl").takeIf { reactPlayback },
      canSeek = state.booleanOrNull("canSeek").takeIf { reactPlayback },
    )
    if (modeChanged && mode == "site") SitePlaybackSample.clear(SystemClock.elapsedRealtime())
    if (reactPlayback) {
      val key = state.getString("mediaKey", null)
      val source = key?.takeIf { it.isNotBlank() && SessionState.hasMedia }?.let { "$mode:$it" }
      // React preview readiness belongs to the previous source until the next regions update.
      if (source != artworkSource) artworkViewport.reset()
      artworkSource = source
    }
    SessionState.roomId?.let {
      SessionArtwork.onMediaIdentity(it, artworkSource)
      if (reactPlayback) SessionArtwork.onPlayback(it, SessionState.playback, frameReady = true)
    }
    refreshArtwork()
    if (modeChanged && mode == "site") sampleSitePlayback()
  }

  /** A paused video may have emitted its last sample before the native session was ready. */
  private fun sampleSitePlayback() {
    if (!SessionState.roomActive || SessionState.mode != "site" || siteQuiescent || !siteFrames.ready) return
    val webView = siteRef ?: return
    val document = siteFrames.document
    val script =
      "if(window.__heliwatchDocument===$document&&window.__heliwatchFrameDocument===$document&&" +
        "window.__heliwatch&&typeof window.__heliwatch.samplePlayback==='function')" +
        "window.__heliwatch.samplePlayback();"
    runCatching { webView.evaluateJavascript(script, null) }
      .onFailure { Log.w(TAG, "sampleSitePlayback", it) }
  }

  private fun resetSitePlayback() {
    siteCanvasTainted = false
    if (SessionState.mode != "site") return
    SitePlaybackSample.clear(SystemClock.elapsedRealtime())
    artworkSource = null
    SessionArtwork.clear()
    syncSitePlayback()
  }

  private fun syncSitePlayback() {
    if (isFullscreen()) updateFullscreenOrientation()
    pipRef?.apply()
    activityRef?.get()?.applicationContext?.let { context ->
      SessionService.sync(context)?.let(::onServiceError)
    }
  }

  private fun refreshArtwork() {
    val roomId = SessionState.roomId ?: return
    val source = artworkSource ?: return
    val activity = activityRef?.get() ?: return
    val container = containerRef ?: return
    val previewRect = artworkViewport.current(SessionState.mode)
    if (!SessionState.hasMedia || !isRoomVisible() || container.isBrowsing ||
      activity.isInPictureInPictureMode || fileChooserOpen || previewRect == null) {
      SessionArtwork.onHidden(roomId)
      return
    }
    val rect = if (SessionState.mode == "site") {
      if (siteFrames.ready) container.siteVideoRectInWindow() else null
    } else previewRect
    if (rect == null) SessionArtwork.onHidden(roomId)
    else SessionArtwork.requestWhileVisible(activity, rect, roomId, source)
  }

  /** Canvas may be unreadable for embedded players; reuse the already validated media preview. */
  internal fun onArtworkFrame(roomId: String, frame: android.graphics.Bitmap) {
    if (!siteCanvasTainted || !SessionState.isCurrent(roomId) || SessionState.mode != "site" ||
      siteQuiescent || !siteFrames.ready || !isRoomVisible() || containerRef?.isBrowsing != false) return
    val palette = VideoPalette.from(frame) ?: return
    palette.put("document", siteFrames.document)
    palette.put("native", true)
    emitEvent(JSObject().apply {
      put("t", "page")
      put("event", "frame")
      put("data", palette)
    })
  }

  fun destroy(activity: AppCompatActivity) {
    if (activityRef?.get() !== activity) return
    backCaptured = false
    backCallback?.remove()
    backCallback = null
    cancelPendingFileChooser()
    stopSession()
    previousOrientation = null
    pipRef?.release()
    pipRef = null
    frameHooks.values.forEach { it.remove() }
    frameHooks.clear()
    siteRef?.destroy()
    siteRef = null
    containerRef = null
    tauriRef = null
    pluginRef = null
    fileLauncher = null
    activityRef = null
    pendingEvents.clear()
    TimerGuard.clear()
  }

  // ---------- Внутреннее ----------

  private fun setupFileChooser(activity: AppCompatActivity) {
    try {
      fileLauncher = activity.registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
      ) { result ->
        onFileChooserResult(result.resultCode, result.data)
      }
    } catch (error: IllegalStateException) {
      Log.w(TAG, "file chooser launcher недоступен", error)
    }
  }

  private fun setupBackHandling(activity: AppCompatActivity) {
    backCallback?.remove()
    val callback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (containerRef?.isFullscreen == true) {
          hideFullscreen()
          return
        }
        browsePage?.view?.let { search ->
          // Свайп остаётся в поиске даже на первой странице; выход — кнопкой «Отмена».
          if (search.canGoBack()) search.goBack()
          return
        }
        if (backCaptured || roomFullscreen) {
          // Панель React открыта: отдаём back ей, историю сайта не трогаем.
          emitEvent(JSObject().apply {
            put("t", "back-overlay")
          })
          return
        }
        val site = siteRef
        if (SessionState.roomActive && !siteQuiescent && site != null && site.canGoBack()) {
          site.goBack()
          return
        }
        val now = System.currentTimeMillis()
        if (now > backArmedUntil) {
          backArmedUntil = now + BACK_ARM_MS
          emitEvent(JSObject().apply {
            put("t", "back-root")
          })
          return
        }
        isEnabled = false
        activity.onBackPressedDispatcher.onBackPressed()
        isEnabled = true
      }
    }
    activity.onBackPressedDispatcher.addCallback(activity, callback)
    backCallback = callback
  }

  private fun cancelPendingFileChooser() {
    pendingFileCallback?.onReceiveValue(null)
    pendingFileCallback = null
    fileChooserOpen = false
  }

  private fun injectHook(webView: WebView) {
    val source = hookSource ?: return
    if (!isCurrentSite(webView)) return
    val search = webView === browsePage?.view
    val document = siteFrames.document
    val player = if (search) "null" else sitePlayer?.toString() ?: "null"
    val hook = PageHook.wrap("window.__heliwatchDocument = $document; window.__heliwatchSearch = $search; window.__heliwatchPlayer = $player;\n$source")
    val script = if (search) hook else
      "(function(){var result=$hook;" +
        "if((result==='ok'||result==='already')&&!(window.__heliwatchFrameDocument>$document))" +
        "window.__heliwatchFrameDocument=$document;return result;})();"
    webView.evaluateJavascript(script) { result ->
      if (!isCurrentSite(webView) || (!search && document != siteFrames.document)) return@evaluateJavascript
      val ok = result == "\"ok\"" || result == "\"already\""
      if (!search && ok && siteFrames.markReady(document)) {
        applySiteWindow(webView)
        if (activityRef?.get()?.isInPictureInPictureMode == true) setSitePipClass(true)
        sampleSitePlayback()
      }
      emitSiteEvent(webView, JSObject().apply {
        put("t", "hook")
        put("ready", ok)
        put("href", webView.url ?: "")
      })
    }
  }

  private fun onPageMessage(message: JSONObject, browseId: String? = null) {
    if (Looper.myLooper() != Looper.getMainLooper()) {
      mainHandler.post { onPageMessage(message, browseId) }
      return
    }
    if (browseId == null && (siteQuiescent || message.optLong("document", -1) != siteFrames.document)) {
      ignoredPageMessages++
      return
    }
    if (browseId != null && browsePage?.id != browseId) return
    val type = message.optString("t")
    if (type.isEmpty() || type.length > 32) return
    if (browseId != null && type != "hook-ready" && type != "selection" &&
      !(type == "video" && message.optString("event") == "selected")) return
    if (browseId == null && type == "frame") {
      siteCanvasTainted = message.optBoolean("tainted")
      if (siteCanvasTainted) SessionState.roomId?.let { roomId ->
        SessionArtwork.snapshot(roomId).bitmap?.let { onArtworkFrame(roomId, it) }
      }
    }
    if (browseId != null && type == "video" && message.optString("event") == "selected" &&
      message.optBoolean("found")) browsePage?.let {
      it.selected = message
      it.selectedAt = SystemClock.elapsedRealtime()
    }
    if (browseId == null && type == "video") lastVideoDiagnostic = JSONObject().apply {
      for (key in listOf("document", "event", "found", "count", "playing", "width", "height", "readyState", "networkState", "error")) {
        if (message.has(key)) put(key, message.get(key))
      }
    }
    if (browseId == null && SessionState.roomActive && SessionState.mode == "site") {
      SitePlaybackSample.from(message)?.let { sample ->
        sample.apply(SystemClock.elapsedRealtime())
        artworkSource = if (sample.found) "site:${siteRef?.url.orEmpty()}|${sample.source}" else null
        SessionState.roomId?.let {
          SessionArtwork.onMediaIdentity(it, artworkSource)
          // The HTML player can report dimensions and position before it has a frame to show.
          SessionArtwork.onPlayback(it, SessionState.playback, frameReady = message.optInt("readyState", 2) >= 2)
        }
        refreshArtwork()
        syncSitePlayback()
      }
    }
    emitEvent(JSObject().apply {
      put("t", "page")
      put("event", type)
      put("data", message)
      if (browseId != null) put("browseId", browseId)
    })
  }

  private fun emitSiteEvent(view: WebView, payload: JSObject) {
    if (view !== siteRef) {
      val page = browsePage?.takeIf { it.view === view } ?: return
      payload.put("browseId", page.id)
    }
    emitEvent(payload)
  }

  private fun emitNav(webView: WebView, url: String?, loading: Boolean) {
    val blank = isBlankSite(webView)
    emitSiteEvent(webView, JSObject().apply {
      put("t", "nav")
      put("url", url ?: webView.url ?: "")
      put("title", if (blank) "" else webView.title ?: "")
      put("canGoBack", !blank && webView.canGoBack())
      put("canGoForward", !blank && webView.canGoForward())
      put("loading", loading)
    })
  }

  private fun emitTap(target: WebViewTapRouter.Target, xCss: Float, yCss: Float) {
    emitEvent(JSObject().apply {
      put("t", "tap")
      put(
        "target",
        when (target) {
          WebViewTapRouter.Target.REACT -> "react"
          WebViewTapRouter.Target.SITE -> "site"
          WebViewTapRouter.Target.BLOCKED -> "blocked"
        },
      )
      put("x", xCss.toDouble())
      put("y", yCss.toDouble())
    })
  }

  private fun emitError(message: String) {
    emitEvent(JSObject().apply {
      put("t", "error")
      put("message", message)
    })
  }

  private fun emitEvent(payload: JSObject) {
    mainHandler.post {
      val plugin = pluginRef
      if (plugin != null && plugin.hasSiteListener()) {
        plugin.trigger(HeliWatchPlugin.EVENT, payload)
      } else {
        if (pendingEvents.size >= MAX_PENDING_EVENTS) {
          pendingEvents.removeFirst()
        }
        pendingEvents.addLast(payload)
      }
    }
  }

  private fun flushPending() {
    val plugin = pluginRef ?: return
    while (pendingEvents.isNotEmpty() && plugin.hasSiteListener()) {
      plugin.trigger(HeliWatchPlugin.EVENT, pendingEvents.removeFirst())
    }
  }

  private fun transparent(webView: WebView) {
    webView.setBackgroundColor(Color.TRANSPARENT)
  }
}
