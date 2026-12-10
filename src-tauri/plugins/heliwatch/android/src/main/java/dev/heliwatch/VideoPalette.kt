package dev.heliwatch

import android.graphics.Bitmap
import android.graphics.Color
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.pow
import kotlin.math.roundToInt

/** Only tiny colour statistics leave the existing, visibility-checked artwork capture. */
internal object VideoPalette {
  fun from(bitmap: Bitmap): JSONObject? {
    val sums = Array(5) { DoubleArray(4) }
    for (y in 0 until 16) for (x in 0 until 16) {
      val pixel = bitmap.getPixel(x * bitmap.width / 16, y * bitmap.height / 16)
      if (Color.alpha(pixel) < 24) continue
      val rgb = doubleArrayOf(linear(Color.red(pixel)), linear(Color.green(pixel)), linear(Color.blue(pixel)))
      val light = rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722
      if (light < 0.02 || light > 0.95) continue
      val quadrant = 1 + (if (x < 8) 0 else 1) + (if (y < 8) 0 else 2)
      for (index in intArrayOf(0, quadrant)) {
        for (channel in 0..2) sums[index][channel] += rgb[channel]
        sums[index][3]++
      }
    }
    fun color(index: Int): JSONObject? {
      val sample = sums[index]
      if (sample[3] == 0.0) return null
      return JSONObject().apply {
        for ((channel, key) in listOf("r", "g", "b").withIndex()) put(key, encoded(sample[channel] / sample[3]))
      }
    }
    val average = color(0) ?: return null
    return JSONObject().apply {
      put("rgb", average)
      put("colors", JSONArray().apply { for (index in 1..4) put(color(index) ?: average) })
    }
  }

  private fun linear(value: Int): Double {
    val channel = value / 255.0
    return if (channel <= 0.04045) channel / 12.92 else ((channel + 0.055) / 1.055).pow(2.4)
  }

  private fun encoded(value: Double): Int = ((if (value <= 0.0031308) value * 12.92
    else 1.055 * value.pow(1.0 / 2.4) - 0.055) * 255).roundToInt().coerceIn(0, 255)
}
