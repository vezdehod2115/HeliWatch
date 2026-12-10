package dev.heliwatch

import android.content.Context
import android.view.View
import android.webkit.WebView

/**
 * A room player remains a visible Chromium page while its Activity is in PiP/background.
 * Forwarding a VISIBLE callback from the parent alone is insufficient: WebView also queries
 * getWindowVisibility when attaching/resizing its rendering surface during the transition.
 * Search WebViews deliberately use the ordinary WebView lifecycle.
 */
internal class PlaybackWebView(context: Context) : WebView(context) {
  var roomPlayback = true

  override fun getWindowVisibility(): Int =
    if (roomPlayback && SessionState.roomActive) View.VISIBLE else super.getWindowVisibility()

  override fun onWindowVisibilityChanged(visibility: Int) {
    super.onWindowVisibilityChanged(if (roomPlayback && SessionState.roomActive) View.VISIBLE else visibility)
  }
}
