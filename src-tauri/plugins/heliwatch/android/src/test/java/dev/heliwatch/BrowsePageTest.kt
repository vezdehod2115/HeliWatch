package dev.heliwatch

import android.webkit.WebView
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class BrowsePageTest {
  private class View : WebView(RuntimeEnvironment.getApplication()) {
    var destroyed = 0
    override fun destroy() { destroyed++; super.destroy() }
  }
  @Test fun closesSearchExactlyOnceAndPreservesAdoptedPlayer() {
    val abandoned = View()
    val page = BrowsePage("search", abandoned)
    var removed = 0
    repeat(2) { page.close { removed++ } }
    assertEquals(1, abandoned.destroyed)
    assertEquals(1, removed)
    val adopted = View()
    val current = BrowsePage("adopted", adopted)
    current.adopt()
    current.close { fail("adopted view belongs to the room") }
    assertEquals(0, adopted.destroyed)
    adopted.destroy()
  }
}
