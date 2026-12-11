package dev.heliwatch

import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import org.junit.Assert.*
import org.junit.After
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class BrowseBackTest {
  private class HistoryView : WebView(RuntimeEnvironment.getApplication()) {
    var remaining = 2
    var backCalls = 0
    override fun canGoBack() = remaining > 0
    override fun goBack() { backCalls++; remaining-- }
  }

  @After fun cleanup() {
    ReflectionHelpers.setField(HeliWatchBridge, "browsePage", null)
    ReflectionHelpers.setField(HeliWatchBridge, "backCaptured", false)
    ReflectionHelpers.getField<OnBackPressedCallback?>(HeliWatchBridge, "backCallback")?.remove()
    ReflectionHelpers.setField(HeliWatchBridge, "backCallback", null)
  }

  private fun installSearch(view: WebView): Any {
    val pageClass = HeliWatchBridge::class.java.declaredClasses.first { it.simpleName == "BrowsePage" }
    val constructor = pageClass.declaredConstructors.first { it.parameterCount == 4 }
    constructor.isAccessible = true
    val page = constructor.newInstance("search", view, null, 0L)
    ReflectionHelpers.setField(HeliWatchBridge, "browsePage", page)
    return page
  }

  @Test fun systemBackUsesSearchHistoryAndKeepsSearchAtFirstPageDespiteReactCapture() {
    val view = HistoryView()
    val activity = Robolectric.buildActivity(AppCompatActivity::class.java).get()
    try {
      val page = installSearch(view)
      HeliWatchBridge.navigate("back-capture-on", null)
      val setup = HeliWatchBridge::class.java.getDeclaredMethod("setupBackHandling", AppCompatActivity::class.java)
      setup.isAccessible = true
      setup.invoke(HeliWatchBridge, activity)
      val callback = ReflectionHelpers.getField<OnBackPressedCallback>(HeliWatchBridge, "backCallback")
      repeat(3) { callback.handleOnBackPressed() }
      assertEquals(2, view.backCalls)
      assertSame(page, ReflectionHelpers.getField<Any>(HeliWatchBridge, "browsePage"))
      assertTrue(callback.isEnabled)
    } finally { view.destroy() }
  }

  @Test fun delayedSearchBackRejectsAnotherSessionAndDoesNothingWithoutHistory() {
    val view = HistoryView()
    try {
      val page = installSearch(view)
      HeliWatchBridge.navigate("back", "old-search")
      assertEquals(0, view.backCalls)
      repeat(3) { HeliWatchBridge.navigate("back", "search") }
      assertEquals(2, view.backCalls)
      assertSame(page, ReflectionHelpers.getField<Any>(HeliWatchBridge, "browsePage"))
    } finally { view.destroy() }
  }
}
