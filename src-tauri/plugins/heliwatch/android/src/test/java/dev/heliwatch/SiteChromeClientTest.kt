package dev.heliwatch

import android.net.Uri
import android.webkit.PermissionRequest
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class SiteChromeClientTest {
  @Test fun thirdPartyCaptureIsDeniedInPlayerAndSearchEvenForMixedResources() {
    for (search in listOf(false, true)) {
      for (resources in listOf(
        arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE),
        arrayOf(PermissionRequest.RESOURCE_VIDEO_CAPTURE),
        arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE, PermissionRequest.RESOURCE_VIDEO_CAPTURE),
        arrayOf("unknown.permission"),
        emptyArray<String>(),
      )) {
        val request = CaptureRequest(resources)
        SiteChromeClient(search).onPermissionRequest(request)
        assertEquals("search=$search resources=${resources.toList()}", 1, request.denials)
        assertEquals(0, request.grants)
      }
    }
  }

  private class CaptureRequest(private val requested: Array<String>) : PermissionRequest() {
    var denials = 0
    var grants = 0
    override fun getOrigin(): Uri = Uri.parse("https://third-party.example")
    override fun getResources(): Array<String> = requested
    override fun deny() { denials++ }
    override fun grant(resources: Array<String>) { grants++ }
  }
}
