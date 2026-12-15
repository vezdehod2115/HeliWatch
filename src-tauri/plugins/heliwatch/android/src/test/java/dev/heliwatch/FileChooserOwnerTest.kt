package dev.heliwatch

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.webkit.ValueCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityOptionsCompat
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class FileChooserOwnerTest {
  private fun owner(): FileChooserOwner = FileChooserOwner().apply {
    launcher = object : ActivityResultLauncher<Intent>() {
      override fun launch(input: Intent, options: ActivityOptionsCompat?) {}
      override fun unregister() {}
      override val contract: ActivityResultContract<Intent, *> = ActivityResultContracts.StartActivityForResult()
    }
  }

  @Test fun lateResultsCannotReachReplacementAndCloseIsIdempotent() {
    val old = owner()
    val received = mutableListOf<Array<Uri>?>()
    assertTrue(old.begin(ValueCallback { received.add(it) }))
    assertFalse(old.begin(ValueCallback { fail("second picker must be rejected") }))
    old.close()
    old.close()
    assertEquals(1, received.size)
    assertNull(received[0])
    val fresh = owner()
    var delivered = 0
    assertTrue(fresh.begin(ValueCallback { delivered++ }))
    old.result(Activity.RESULT_CANCELED, null)
    assertEquals(0, delivered)
    fresh.result(Activity.RESULT_CANCELED, null)
    fresh.result(Activity.RESULT_CANCELED, null)
    assertEquals(1, delivered)
    fresh.close()
  }
}
