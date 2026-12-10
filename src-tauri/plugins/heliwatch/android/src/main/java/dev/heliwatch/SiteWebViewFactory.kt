package dev.heliwatch

import android.app.Activity
import android.graphics.Color
import android.os.Build
import android.webkit.CookieManager
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/** WebView сайта: мобильный UA, куки и ограниченный мост к приложению. */
object SiteWebViewFactory {
  fun create(activity: Activity, bridge: NativeBridge, search: Boolean = false): WebView {
    val webView = if (search) WebView(activity) else PlaybackWebView(activity)
    webView.setBackgroundColor(if (search) Color.BLACK else Color.TRANSPARENT)
    webView.isFocusable = true
    webView.isFocusableInTouchMode = true
    webView.overScrollMode = android.view.View.OVER_SCROLL_NEVER

    webView.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      databaseEnabled = true
      mediaPlaybackRequiresUserGesture = search
      mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
      allowFileAccess = !search
      allowContentAccess = !search
      javaScriptCanOpenWindowsAutomatically = false
      setSupportMultipleWindows(false)
      useWideViewPort = true
      loadWithOverviewMode = true
      setSupportZoom(false)
      builtInZoomControls = false
      displayZoomControls = false
      textZoom = 100
      cacheMode = WebSettings.LOAD_DEFAULT
      userAgentString = mobileChromeUserAgent(userAgentString)
    }

    CookieManager.getInstance().apply {
      setAcceptCookie(true)
      setAcceptThirdPartyCookies(webView, true)
    }

    if (search && WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) {
      // Muting the whole WebView also covers players inside cross-origin frames.
      WebViewCompat.setAudioMuted(webView, true)
    }
    webView.addJavascriptInterface(bridge, "HeliNative")
    webView.webViewClient = SiteWebViewClient(search)
    webView.webChromeClient = SiteChromeClient(search)
    HeliWatchBridge.installFrameHook(webView, search)

    return webView
  }

  /**
   * WebView UA содержит «; wv» и «Version/4.0» — по ним сайты распознают
   * встроенный браузер. Убираем маркеры, чтобы получить мобильный Chrome.
   */
  private fun mobileChromeUserAgent(defaultUa: String?): String {
    if (defaultUa.isNullOrBlank()) {
      return "Mozilla/5.0 (Linux; Android ${Build.VERSION.RELEASE}; ${Build.MODEL}) " +
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    }
    return defaultUa
      .replace("; wv", "")
      .replace("Version/4.0 ", "")
  }
}
