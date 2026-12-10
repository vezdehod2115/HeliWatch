package dev.heliwatch

import android.graphics.Rect
import android.view.View
import android.webkit.WebView
import android.widget.FrameLayout
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.json.JSONArray

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class BrowseHandoffTest {
  @Test fun confirmedPlayerSurvivesNativeJsonKeyReorderingButRejectsAnotherPlayer() {
    val chosen = JSONArray("""[{"url":"https://player.example/watch","index":0}]""")
    val transported = JSONArray("""[{"index":0,"url":"https://player.example/watch"}]""")
    assertTrue(HeliWatchBridge.sameSitePlayer(chosen, transported))
    assertFalse(HeliWatchBridge.sameSitePlayer(chosen, JSONArray("""[{"index":1,"url":"https://player.example/watch"}]""")))
    assertFalse(HeliWatchBridge.sameSitePlayer(chosen, JSONArray("""[{"index":0,"url":"https://other.example/watch"}]""")))
    assertFalse(HeliWatchBridge.sameSitePlayer(chosen, JSONArray()))
    assertFalse(HeliWatchBridge.sameSitePlayer(chosen, null))
    assertTrue(HeliWatchBridge.sameSitePlayer(JSONArray(), JSONArray()))
  }

  @Test fun handoffKeepsTheSearchWebViewAttachedAndMovesClippingToIt() {
    val context = RuntimeEnvironment.getApplication()
    val old = WebView(context)
    val react = WebView(context)
    val selected = WebView(context)
    val unrelated = WebView(context)
    val container = HeliWatchContainer(context, old, react)
    val params = FrameLayout.LayoutParams(400, 800)
    container.addView(old, params)
    container.addView(react, FrameLayout.LayoutParams(params))
    val width = View.MeasureSpec.makeMeasureSpec(400, View.MeasureSpec.EXACTLY)
    val height = View.MeasureSpec.makeMeasureSpec(800, View.MeasureSpec.EXACTLY)
    container.measure(width, height)
    container.layout(0, 0, 400, 800)
    try {
      assertTrue(container.showBrowse(selected, 24))
      assertFalse(container.adoptBrowse(unrelated))
      val clip = Rect(10, 100, 370, 303)
      container.setSiteFrame(clip)
      assertTrue(container.adoptBrowse(selected))
      container.measure(width, height)
      container.layout(0, 0, 400, 800)
      assertNull(old.parent)
      assertSame(container, selected.parent)
      assertEquals(0, container.indexOfChild(selected))
      assertEquals(1, container.indexOfChild(react))
      assertEquals(0, (selected.layoutParams as FrameLayout.LayoutParams).topMargin)
      // ShadowWebView skips Chromium's layout; set bounds before checking native clipping.
      selected.left = 0
      selected.top = 0
      selected.right = 400
      selected.bottom = 800
      container.setSiteFrame(clip)
      assertEquals(clip, selected.clipBounds)
      assertFalse(container.isBrowsing)
      container.hideBrowse(selected) // Late browse-close must not remove the room player.
      assertSame(container, selected.parent)
      assertFalse(container.adoptBrowse(selected))
      val next = WebView(context)
      try {
        assertTrue(container.showBrowse(next, 24))
        container.hideBrowse(next)
        assertSame(container, selected.parent)
      } finally { next.destroy() }
    } finally {
      container.removeAllViews()
      old.destroy(); react.destroy(); selected.destroy(); unrelated.destroy()
    }
  }
}
