package dev.heliwatch

import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class ExternalNavigationTest {
  @Test fun customSchemeIsLaunchedAsBrowsableView() {
    val uri = Uri.parse("customapp://watch/1")
    var launched: Intent? = null
    assertTrue(ExternalNavigation.open(uri, { launched = it }, { fail(it) }))
    assertEquals(Intent.ACTION_VIEW, launched!!.action)
    assertEquals(uri, launched!!.data)
    assertTrue(launched!!.hasCategory(Intent.CATEGORY_BROWSABLE))
    assertEquals(Intent.FLAG_ACTIVITY_NEW_TASK, launched!!.flags)
  }

  @Test fun intentUrlKeepsDataAndPackageWithoutPageSuppliedPrivileges() {
    val uri = Uri.parse("intent://watch/1#Intent;scheme=customapp;package=org.example.player;" +
      "action=android.intent.action.DELETE;component=org.example.player/.PrivateActivity;" +
      "launchFlags=0x3;S.private=value;end")
    var launched: Intent? = null
    assertTrue(ExternalNavigation.open(uri, { launched = it }, { fail(it) }))
    assertEquals("customapp://watch/1", launched!!.data.toString())
    assertEquals("org.example.player", launched!!.`package`)
    assertEquals(Intent.ACTION_VIEW, launched!!.action)
    assertNull(launched!!.component)
    assertNull(launched!!.selector)
    assertNull(launched!!.extras)
    assertEquals(Intent.FLAG_ACTIVITY_NEW_TASK, launched!!.flags)
    assertTrue(launched!!.hasCategory(Intent.CATEGORY_BROWSABLE))
  }

  @Test fun missingHandlerAndSecurityFailureReportStableErrorWithoutUrl() {
    for (failure in listOf(ActivityNotFoundException("private URL"), SecurityException("private URL"))) {
      val errors = mutableListOf<String>()
      assertFalse(ExternalNavigation.open(Uri.parse("customapp://watch?private=value"),
        { throw failure }, { errors.add(it) }))
      assertEquals(listOf(ExternalNavigation.OPEN_ERROR), errors)
      assertFalse(errors.single().contains("private"))
    }
  }

  @Test fun malformedIntentIsRejectedBeforeLaunch() {
    var launches = 0
    val errors = mutableListOf<String>()
    assertFalse(ExternalNavigation.open(Uri.parse("intent://watch#Intent;scheme=x;launchFlags=invalid;end"),
      { launches++ }, { errors.add(it) }))
    assertEquals(0, launches)
    assertEquals(listOf(ExternalNavigation.OPEN_ERROR), errors)
  }
}
