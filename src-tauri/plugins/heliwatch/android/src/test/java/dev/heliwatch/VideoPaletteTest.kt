package dev.heliwatch

import android.graphics.Bitmap
import android.graphics.Color
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(manifest = Config.NONE, sdk = [28])
class VideoPaletteTest {
  @Test fun keepsSpatialColorsAndIgnoresBlackBars() {
    val bitmap = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
    val colors = intArrayOf(Color.rgb(240, 30, 40), Color.rgb(30, 50, 230), Color.rgb(30, 200, 70), Color.rgb(220, 180, 30))
    for (y in 0 until 16) for (x in 0 until 16) {
      bitmap.setPixel(x, y, if (y == 0 || y == 15) Color.BLACK else colors[(if (x < 8) 0 else 1) + (if (y < 8) 0 else 2)])
    }
    val palette = VideoPalette.from(bitmap)!!.getJSONArray("colors")
    for (index in 0..3) {
      assertEquals(Color.red(colors[index]), palette.getJSONObject(index).getInt("r"))
      assertEquals(Color.green(colors[index]), palette.getJSONObject(index).getInt("g"))
      assertEquals(Color.blue(colors[index]), palette.getJSONObject(index).getInt("b"))
    }
    bitmap.eraseColor(Color.BLACK)
    assertNull(VideoPalette.from(bitmap))
    bitmap.recycle()
  }
}
