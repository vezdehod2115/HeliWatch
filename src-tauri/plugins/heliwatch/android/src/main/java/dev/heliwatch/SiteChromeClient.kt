package dev.heliwatch

import android.content.Context
import android.util.Log
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView

/** Fullscreen-видео, системный пикер файла, микрофон и консоль сайта. */
class SiteChromeClient(
  private val search: Boolean,
) : WebChromeClient() {
  override fun onShowFileChooser(
    webView: WebView,
    filePathCallback: ValueCallback<Array<android.net.Uri>>,
    fileChooserParams: FileChooserParams,
  ): Boolean {
    return !search && HeliWatchBridge.showFileChooser(filePathCallback, fileChooserParams)
  }

  override fun onPermissionRequest(request: PermissionRequest) {
    // Разрешение Android для голосового чата не является согласием на захват
    // микрофона произвольным сайтом в WebView. Запросы сайтов пока запрещены.
    request.deny()
  }

  override fun onShowCustomView(view: View, callback: CustomViewCallback) {
    if (search) callback.onCustomViewHidden() else HeliWatchBridge.showFullscreen(view, callback)
  }

  override fun onHideCustomView() {
    if (!search) HeliWatchBridge.hideFullscreen()
  }

  override fun onCreateWindow(
    view: WebView,
    isDialog: Boolean,
    isUserGesture: Boolean,
    resultMsg: android.os.Message,
  ): Boolean = false

  override fun onConsoleMessage(consoleMessage: ConsoleMessage): Boolean {
    Log.d(
      TAG,
      "site console: ${consoleMessage.message()} " +
        "@${consoleMessage.sourceId()}:${consoleMessage.lineNumber()}",
    )
    return true
  }

  override fun onReceivedTitle(view: WebView, title: String?) {
    HeliWatchBridge.onTitle(view, title)
  }

  private companion object {
    const val TAG = "HeliWatchSite"
  }
}
