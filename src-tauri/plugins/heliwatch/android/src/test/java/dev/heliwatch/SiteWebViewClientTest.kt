package dev.heliwatch

import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class SiteWebViewClientTest {
  @Test fun externalSchemesAreConsumedByBothCallbacksInBothWebViews() {
    val view = WebView(RuntimeEnvironment.getApplication())
    try {
      for (search in listOf(false, true)) {
        for (handled in listOf(false, true)) {
          val opened = mutableListOf<Uri>()
          val client = SiteWebViewClient(search) { opened.add(it); handled }
          for (url in listOf("mailto:test@example.org", "tel:123", "customapp://watch/1",
            "intent://watch/1#Intent;scheme=customapp;end")) {
            assertTrue(client.shouldOverrideUrlLoading(view, Request(url)))
            @Suppress("DEPRECATION")
            assertTrue(client.shouldOverrideUrlLoading(view, url))
            assertEquals(listOf(Uri.parse(url)), opened)
            opened.clear()
          }
        }
      }
    } finally { view.destroy() }
  }

  @Test fun externalSchemesFromFramesOrWithoutGestureAreConsumedWithoutLaunch() {
    val view = WebView(RuntimeEnvironment.getApplication())
    try {
      for (search in listOf(false, true)) {
        val opened = mutableListOf<Uri>()
        val client = SiteWebViewClient(search) { opened.add(it); true }
        for ((mainFrame, gesture) in listOf(false to false, false to true, true to false)) {
          assertTrue(client.shouldOverrideUrlLoading(view, Request("customapp://watch/1", mainFrame, gesture)))
        }
        @Suppress("DEPRECATION")
        assertTrue(client.shouldOverrideUrlLoading(view, "customapp://watch/1"))
        assertTrue(opened.isEmpty())
      }
    } finally { view.destroy() }
  }

  @Test fun webNavigationStaysInBothWebViewsAndPlayerKeepsLocalFiles() {
    val view = WebView(RuntimeEnvironment.getApplication())
    try {
      for (search in listOf(false, true)) {
        val opened = mutableListOf<Uri>()
        val client = SiteWebViewClient(search) { opened.add(it); true }
        for (url in listOf("https://example.org/watch", "http://example.org", "HTTPS://example.org")) {
          for (mainFrame in listOf(false, true)) {
            for (gesture in listOf(false, true)) {
              assertFalse(client.shouldOverrideUrlLoading(view, Request(url, mainFrame, gesture)))
            }
          }
          @Suppress("DEPRECATION")
          assertFalse(client.shouldOverrideUrlLoading(view, url))
        }
        assertTrue(opened.isEmpty())
        val local = "file:///android_asset/blank.html"
        assertEquals(search, client.shouldOverrideUrlLoading(view, Request(local)))
        @Suppress("DEPRECATION")
        assertEquals(search, client.shouldOverrideUrlLoading(view, local))
        assertEquals(if (search) 1 else 0, opened.size)
      }
    } finally { view.destroy() }
  }

  private class Request(
    private val href: String,
    private val mainFrame: Boolean = true,
    private val gesture: Boolean = true,
  ) : WebResourceRequest {
    override fun getUrl(): Uri = Uri.parse(href)
    override fun isForMainFrame() = mainFrame
    override fun isRedirect() = false
    override fun hasGesture() = gesture
    override fun getMethod() = "GET"
    override fun getRequestHeaders(): Map<String, String> = emptyMap()
  }
}
