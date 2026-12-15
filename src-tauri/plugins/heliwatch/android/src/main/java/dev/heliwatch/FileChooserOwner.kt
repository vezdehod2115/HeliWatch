package dev.heliwatch

import android.content.Intent
import android.net.Uri
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.activity.result.ActivityResultLauncher

/** One Activity's picker owns its callback; late results cannot reach a replacement owner. */
internal class FileChooserOwner {
  var launcher: ActivityResultLauncher<Intent>? = null
  private var callback: ValueCallback<Array<Uri>>? = null
  private var closed = false
  val open: Boolean get() = callback != null

  fun begin(next: ValueCallback<Array<Uri>>): Boolean {
    if (closed || launcher == null || open) return false
    callback = next
    return true
  }

  fun abandon() { callback = null }

  fun result(code: Int, data: Intent?) {
    if (closed) return
    val current = callback ?: return
    callback = null
    val uris = try { WebChromeClient.FileChooserParams.parseResult(code, data) } catch (_: Exception) { null }
    current.onReceiveValue(uris)
  }

  fun cancel() {
    val current = callback
    callback = null
    current?.onReceiveValue(null)
  }

  fun close() {
    if (closed) return
    closed = true
    cancel()
    launcher?.unregister()
    launcher = null
  }
}
