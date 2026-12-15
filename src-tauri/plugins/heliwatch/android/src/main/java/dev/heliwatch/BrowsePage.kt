package dev.heliwatch

import android.webkit.WebView
import org.json.JSONObject

/** A search page transfers its WebView on adoption, otherwise closes it exactly once. */
internal class BrowsePage(
  val id: String,
  val view: WebView,
  var selected: JSONObject? = null,
  var selectedAt: Long = 0,
) {
  private var released = false
  fun adopt() { released = true }
  fun close(beforeDestroy: (WebView) -> Unit) {
    if (released) return
    released = true
    view.stopLoading()
    view.removeJavascriptInterface("HeliNative")
    beforeDestroy(view)
    view.destroy()
  }
}
