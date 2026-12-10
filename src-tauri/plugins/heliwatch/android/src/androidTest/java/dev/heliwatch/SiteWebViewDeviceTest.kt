package dev.heliwatch

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.view.MotionEvent
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import org.junit.Assert.*
import org.junit.Test
import org.junit.Assume.assumeTrue
import org.junit.runner.RunWith
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.io.ByteArrayInputStream
import java.util.Collections

/** Uses an actual Chromium WebView, with the Android microphone permission already granted. */
@RunWith(AndroidJUnit4::class)
class SiteWebViewDeviceTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()

  @Test fun frameHookRunsBeforeScriptsInDynamicAndNestedCrossOriginPlayers() {
    assumeTrue(WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT))
    for (search in listOf(false, true)) {
      val activity = launchActivity()
      val result = FrameHookResult()
      var webView: WebView? = null
      try {
        instrumentation.runOnMainSync {
          HeliWatchBridge.setHookSource("window.frameHookAtStart=String(window.__heliwatchSearch);")
          val view = SiteWebViewFactory.create(activity, NativeBridge { }, search)
          webView = view
          activity.setContentView(view)
          view.addJavascriptInterface(result, "FrameHookResult")
          view.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
              val html = when (request.url.host) {
                "film.example" -> """<script>setTimeout(function(){var f=document.createElement('iframe');
                  f.src='https://player.example/outer';document.body.appendChild(f);},100);</script>"""
                "player.example" -> """<script>FrameHookResult.done('outer:'+window.frameHookAtStart);</script>
                  <iframe src="https://cdn.example/inner"></iframe>"""
                else -> "<script>FrameHookResult.done('inner:'+window.frameHookAtStart);</script>"
              }
              return WebResourceResponse("text/html", "UTF-8", ByteArrayInputStream(html.toByteArray()))
            }
          }
          view.loadUrl("https://film.example/watch")
        }
        assertTrue("document-start in nested frames search=$search", result.finished.await(20, TimeUnit.SECONDS))
        assertEquals(setOf("outer:$search", "inner:$search"), result.values.toSet())
      } finally {
        instrumentation.runOnMainSync {
          webView?.let { HeliWatchBridge.removeFrameHook(it); it.destroy() }
          activity.finish()
        }
      }
    }
  }

  @Test fun getUserMediaIsDeniedInPlayerAndSearchWithAndroidPermissionGranted() {
    instrumentation.uiAutomation.grantRuntimePermission(
      instrumentation.targetContext.packageName, Manifest.permission.RECORD_AUDIO,
    )
    for (search in listOf(false, true)) {
      val activity = launchActivity()
      val result = PageResult()
      val requests = AtomicInteger()
      var webView: WebView? = null
      try {
        instrumentation.runOnMainSync {
          val view = WebView(activity)
          webView = view
          activity.setContentView(view)
          view.settings.javaScriptEnabled = true
          view.addJavascriptInterface(result, "TestResult")
          val chrome = SiteChromeClient(search)
          view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
              requests.incrementAndGet()
              chrome.onPermissionRequest(request)
            }
          }
          view.loadDataWithBaseURL("https://third-party.example/", """
            <script>
            navigator.mediaDevices.getUserMedia({audio:true}).then(stream => {
              stream.getTracks().forEach(track => track.stop());
              TestResult.done('granted');
            }).catch(error => TestResult.done(error.name));
            </script>
          """.trimIndent(), "text/html", "UTF-8", null)
        }
        assertTrue("getUserMedia callback search=$search", result.finished.await(20, TimeUnit.SECONDS))
        assertEquals("real WebView permission request search=$search", 1, requests.get())
        assertEquals("search=$search", "NotAllowedError", result.value)
      } finally {
        instrumentation.runOnMainSync { webView?.destroy(); activity.finish() }
      }
    }
  }

  @Test fun missingExternalHandlerIsConsumedInActualPlayerAndSearchWebViews() {
    for (search in listOf(false, true)) {
      val activity = launchActivity()
      val finished = CountDownLatch(1)
      val opened = CountDownLatch(1)
      val errors = mutableListOf<String>()
      var overridden = false
      var webView: WebView? = null
      try {
        instrumentation.runOnMainSync {
          val view = WebView(activity)
          webView = view
          activity.setContentView(view)
          view.settings.javaScriptEnabled = true
          val client = SiteWebViewClient(search) { uri ->
            ExternalNavigation.open(uri, { activity.startActivity(it) }, { errors.add(it) })
          }
          view.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String?) { finished.countDown() }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
              overridden = client.shouldOverrideUrlLoading(view, request)
              opened.countDown()
              return overridden
            }
          }
          view.loadDataWithBaseURL("https://third-party.example/", """
            <a id="external" style="position:fixed;inset:0;display:block" href="heliwatch-no-handler-test://watch/1">Open</a>
          """.trimIndent(), "text/html", "UTF-8", null)
        }
        assertTrue("initial page search=$search", finished.await(20, TimeUnit.SECONDS))
        val point = IntArray(2)
        instrumentation.runOnMainSync {
          webView!!.getLocationOnScreen(point)
          point[0] += webView!!.width / 2
          point[1] += webView!!.height / 2
        }
        val downAt = SystemClock.uptimeMillis()
        for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
          val event = MotionEvent.obtain(downAt, SystemClock.uptimeMillis(), action,
            point[0].toFloat(), point[1].toFloat(), 0)
          instrumentation.sendPointerSync(event)
          event.recycle()
        }
        assertTrue("external callback search=$search", opened.await(20, TimeUnit.SECONDS))
        assertTrue("unsupported scheme consumed search=$search", overridden)
        assertEquals(listOf(ExternalNavigation.OPEN_ERROR), errors)
        instrumentation.runOnMainSync {
          assertEquals("https://third-party.example/", webView!!.url)
        }
      } finally {
        instrumentation.runOnMainSync { webView?.destroy(); activity.finish() }
      }
    }
  }

  @Test fun automaticExternalNavigationIsConsumedWithoutLaunchingApp() {
    for (search in listOf(false, true)) {
      val activity = launchActivity()
      val loaded = CountDownLatch(1)
      val attempted = CountDownLatch(1)
      val launches = AtomicInteger()
      var consumed = false
      var webView: WebView? = null
      try {
        instrumentation.runOnMainSync {
          val view = WebView(activity)
          webView = view
          activity.setContentView(view)
          view.settings.javaScriptEnabled = true
          val client = SiteWebViewClient(search) { launches.incrementAndGet(); true }
          view.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String?) { loaded.countDown() }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
              consumed = client.shouldOverrideUrlLoading(view, request)
              attempted.countDown()
              return consumed
            }
          }
          view.loadDataWithBaseURL("https://third-party.example/", "<p>Automatic navigation test</p>",
            "text/html", "UTF-8", null)
        }
        assertTrue(loaded.await(20, TimeUnit.SECONDS))
        instrumentation.runOnMainSync {
          webView!!.evaluateJavascript("location.href='heliwatch-device-test://automatic'", null)
        }
        assertTrue("automatic navigation callback search=$search", attempted.await(20, TimeUnit.SECONDS))
        assertTrue(consumed)
        assertEquals(0, launches.get())
      } finally {
        instrumentation.runOnMainSync { webView?.destroy(); activity.finish() }
      }
    }
  }

  @Test fun installedHandlerReceivesBrowsableIntentAndHttpsStaysInternal() {
    val activity = launchActivity()
    val monitor = instrumentation.addMonitor(ExternalTargetTestActivity::class.java.name, null, false)
    var target: Activity? = null
    var webView: WebView? = null
    try {
      instrumentation.runOnMainSync {
        val view = WebView(activity)
        webView = view
        for (search in listOf(false, true)) {
          val client = SiteWebViewClient(search) { fail("HTTPS must remain in WebView"); false }
          @Suppress("DEPRECATION")
          assertFalse(client.shouldOverrideUrlLoading(view, "https://example.org/watch"))
        }
        assertTrue(ExternalNavigation.open(Uri.parse("heliwatch-device-test://watch/1"),
          { activity.startActivity(it) }, { fail(it) }))
      }
      target = instrumentation.waitForMonitorWithTimeout(monitor, 10000)
      assertNotNull("registered external handler opened", target)
      assertEquals("heliwatch-device-test://watch/1", target!!.intent.data.toString())
      assertEquals(Intent.ACTION_VIEW, target!!.intent.action)
      assertTrue(target!!.intent.hasCategory(Intent.CATEGORY_BROWSABLE))
    } finally {
      instrumentation.removeMonitor(monitor)
      instrumentation.runOnMainSync { target?.finish(); webView?.destroy(); activity.finish() }
    }
  }

  private fun launchActivity(): Activity = instrumentation.startActivitySync(
    Intent(instrumentation.targetContext, WebViewTestActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
  )

  class PageResult {
    val finished = CountDownLatch(1)
    @Volatile var value: String? = null
    @JavascriptInterface fun done(result: String) { value = result; finished.countDown() }
  }

  class FrameHookResult {
    val finished = CountDownLatch(2)
    val values = Collections.synchronizedList(mutableListOf<String>())
    @JavascriptInterface fun done(value: String) { values.add(value); finished.countDown() }
  }
}

class WebViewTestActivity : Activity()
class ExternalTargetTestActivity : Activity()
