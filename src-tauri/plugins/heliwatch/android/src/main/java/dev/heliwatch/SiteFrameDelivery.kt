package dev.heliwatch

/** Window geometry belongs to the player WebView, not to the document that happens to be loaded. */
internal class SiteFrameDelivery {
  var document = 0L
    private set
  var desired: String? = null
  var ready = false
    private set

  val readyCommand: String? get() = if (ready) desired else null

  fun beginDocument() {
    document++
    ready = false
  }

  fun markReady(document: Long): Boolean {
    if (document != this.document) return false
    ready = true
    return true
  }

  fun reset() {
    desired = null
    beginDocument()
  }
}
