package dev.heliwatch

import android.graphics.Bitmap
import android.net.Uri
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient

/**
 * Навигация и инжект page-hook.
 *
 * Инжект выполняется на onPageCommitVisible (страница уже видна, DOM строится)
 * и продублирован на onPageFinished — для страниц, где первый колбэк не пришёл.
 * Сам скрипт идемпотентен.
 */
class SiteWebViewClient(
  private val search: Boolean,
  private val openExternal: (Uri) -> Boolean = HeliWatchBridge::openExternal,
) : WebViewClient() {
  override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
    HeliWatchBridge.onPageStarted(view, url)
  }

  override fun onPageCommitVisible(view: WebView, url: String?) {
    HeliWatchBridge.onPageCommitVisible(view, url)
  }

  override fun onPageFinished(view: WebView, url: String?) {
    HeliWatchBridge.onPageFinished(view, url)
  }

  override fun shouldOverrideUrlLoading(
    view: WebView,
    request: WebResourceRequest,
  ): Boolean = overrideNavigation(request.url, request.isForMainFrame && request.hasGesture())

  @Suppress("OVERRIDE_DEPRECATION")
  override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean =
    // This callback cannot prove a user gesture or main frame; consume external URLs only.
    overrideNavigation(Uri.parse(url), allowExternal = false)

  private fun overrideNavigation(uri: Uri, allowExternal: Boolean): Boolean {
    val scheme = uri.scheme
    if (scheme.equals("http", ignoreCase = true) || scheme.equals("https", ignoreCase = true) ||
      (!search && scheme.equals("file", ignoreCase = true))) return false
    if (allowExternal) openExternal(uri)
    // Even a missing handler must not send an unsupported scheme back into WebView.
    return true
  }

  override fun onReceivedError(
    view: WebView,
    request: WebResourceRequest,
    error: WebResourceError,
  ) {
    if (request.isForMainFrame) {
      HeliWatchBridge.onPageError(view, error.description?.toString(), request.url, error.errorCode)
    }
  }
}
