package dev.heliwatch

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.concurrent.TimeUnit
import okhttp3.ConnectionSpec
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody

internal object OtaNetwork {
  private const val CONNECT_SECONDS = 8L
  private const val READ_SECONDS = 15L
  private const val CHECK_SECONDS = 20L
  private const val DOWNLOAD_SECONDS = 180L
  private const val MAX_REDIRECTS = 3
  private val redirects = setOf(301, 302, 303, 307, 308)

  // No application cookies, credentials, browser cache, or automatic redirects.
  private val client = OkHttpClient.Builder()
    .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
    .connectTimeout(CONNECT_SECONDS, TimeUnit.SECONDS)
    .readTimeout(READ_SECONDS, TimeUnit.SECONDS)
    .callTimeout(CHECK_SECONDS, TimeUnit.SECONDS)
    .followRedirects(false)
    .followSslRedirects(false)
    .retryOnConnectionFailure(false)
    .build()

  fun latest(installedCode: Long): OtaAsset? {
    val request = request(OtaPolicy.LATEST_URL)
      .header("Accept", "application/vnd.github+json")
      .header("X-GitHub-Api-Version", "2022-11-28")
      .header("Cache-Control", "no-cache")
      .build()
    val json = try {
      client.newCall(request).execute().use { response ->
        when (response.code) {
          200 -> readMetadata(response.identityBody())
          403, 429 -> throw OtaFailure("GitHub ограничил проверку обновлений. Повторите позже.")
          404 -> throw OtaFailure("Стабильный релиз HeliWatch на GitHub не найден.")
          else -> throw OtaFailure("GitHub не вернул данные о релизе. Повторите позже.")
        }
      }
    } catch (_: IOException) {
      throw OtaFailure("Не удалось проверить обновление. Проверьте интернет и повторите попытку.")
    }
    return OtaPolicy.selectAsset(json, installedCode)
  }

  fun download(asset: OtaAsset, destination: File) {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(DOWNLOAD_SECONDS)
    var url = asset.url
    try {
      repeat(MAX_REDIRECTS + 1) { hop ->
        if (!OtaPolicy.permitsDownloadUrl(url, asset)) throw invalidRedirect()
        val remaining = deadline - System.nanoTime()
        if (remaining <= 0L) throw OtaFailure("Время скачивания APK истекло. Попробуйте ещё раз.")
        val call = client.newCall(request(url).build())
        call.timeout().timeout(remaining, TimeUnit.NANOSECONDS)
        call.execute().use { response ->
          when (response.code) {
            200 -> {
              val body = response.identityBody()
              val length = body.contentLength()
              if (length != -1L && length != asset.size) throw OtaPolicy.wrongSize()
              destination.outputStream().use { output ->
                body.byteStream().use { input -> OtaPolicy.copyVerified(input, output, asset) }
              }
              return
            }
            in redirects -> {
              if (hop == MAX_REDIRECTS) throw invalidRedirect()
              val locations = response.headers.values("Location")
              url = locations.singleOrNull() ?: throw invalidRedirect()
            }
            else -> throw OtaFailure("GitHub не отдал APK. Попробуйте проверить обновление снова.")
          }
        }
      }
    } catch (_: IOException) {
      throw OtaFailure("Не удалось скачать или сохранить APK. Проверьте интернет и свободное место.")
    }
  }

  private fun request(url: String): Request.Builder = Request.Builder()
    .url(url)
    .header("User-Agent", "HeliWatch-Android-OTA")
    .header("Accept-Encoding", "identity")

  private fun Response.identityBody(): ResponseBody {
    val encodings = headers.values("Content-Encoding")
    if (encodings.isNotEmpty() && (encodings.size != 1 || !encodings[0].equals("identity", ignoreCase = true))) {
      throw OtaFailure("GitHub вернул неожиданный формат ответа. Попробуйте позже.")
    }
    return body ?: throw OtaFailure("GitHub вернул пустой ответ. Попробуйте позже.")
  }

  private fun readMetadata(body: ResponseBody): String {
    val limit = OtaPolicy.MAX_METADATA_BYTES
    if (body.contentLength() > limit) throw oversizedMetadata()
    val bytes = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    body.byteStream().use { input ->
      while (true) {
        val read = input.read(buffer, 0, minOf(buffer.size, limit - bytes.size() + 1))
        if (read == -1) break
        if (bytes.size() + read > limit) throw oversizedMetadata()
        bytes.write(buffer, 0, read)
      }
    }
    return bytes.toString(Charsets.UTF_8.name())
  }

  private fun invalidRedirect() = OtaFailure("GitHub перенаправил APK на недоверенный адрес. Установка отменена.")

  private fun oversizedMetadata() = OtaFailure("Ответ GitHub о релизе слишком большой. Попробуйте позже.")
}
