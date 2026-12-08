package dev.heliwatch

import java.io.InputStream
import java.io.OutputStream
import java.net.URI
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener

internal class OtaFailure(message: String) : Exception(message)

@ConsistentCopyVisibility
internal data class OtaVersion private constructor(val name: String, val code: Int) {
  companion object {
    private val pattern = Regex("(0|[1-9][0-9]{0,5})\\.(0|[1-9][0-9]?)\\.(0|[1-9][0-9]?)")

    fun parse(value: String?): OtaVersion? {
      if (value == null || value.length > 12) return null
      val groups = pattern.matchEntire(value)?.groupValues ?: return null
      val code = groups[1].toLong() * 10000 + groups[2].toLong() * 100 + groups[3].toLong()
      if (code !in 1L..2_100_000_000L) return null
      return OtaVersion(value, code.toInt())
    }
  }
}

internal data class OtaAsset(val version: OtaVersion, val size: Long, val sha256: ByteArray) {
  val url: String get() = OtaPolicy.assetUrl(version)
}

internal data class OtaPackage(
  val name: String,
  val versionName: String?,
  val versionCode: Long,
  val signers: Set<String>,
)

internal object OtaPolicy {
  const val APP_ID = "dev.heliwatch.app"
  private const val REPO = "vezdehod2115/HeliWatch"
  private const val REPO_ID = "1460867711"
  const val LATEST_URL = "https://api.github.com/repos/$REPO/releases/latest"
  const val MAX_METADATA_BYTES = 512 * 1024
  const val MAX_APK_BYTES = 128L * 1024 * 1024
  private val digestPattern = Regex("sha256:[0-9a-f]{64}")
  private const val ASSET_ID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}"
  private val releaseAssetPath = Regex("/github-production-release-asset/$REPO_ID/$ASSET_ID")
  private val legacyAssetPath = Regex("/github-production-release-asset-2e65be/$REPO_ID/$ASSET_ID")

  fun assetName(version: OtaVersion): String = "heliwatch-${version.name}.apk"

  fun assetUrl(version: OtaVersion): String =
    "https://github.com/$REPO/releases/download/v${version.name}/${assetName(version)}"

  /** Only a stable release newer than the installed build needs a downloadable APK. */
  fun selectAsset(json: String, installedCode: Long): OtaAsset? {
    val release = try {
      val tokener = JSONTokener(json)
      val value = tokener.nextValue() as? JSONObject ?: throw invalidMetadata()
      if (tokener.nextClean() != '\u0000') throw invalidMetadata()
      value
    } catch (_: JSONException) {
      throw invalidMetadata()
    }
    if (release.opt("draft") != false || release.opt("prerelease") != false) throw invalidMetadata()
    val tag = release.opt("tag_name") as? String
    val version = OtaVersion.parse(tag?.takeIf { it.startsWith('v') }?.substring(1))
      ?: throw invalidMetadata()
    if (version.code <= installedCode) return null

    val assets = release.opt("assets") as? JSONArray ?: throw invalidAsset()
    var apk: JSONObject? = null
    val expectedName = assetName(version)
    for (i in 0 until assets.length()) {
      val asset = assets.optJSONObject(i) ?: continue
      if (asset.opt("name") != expectedName) continue
      if (apk != null) throw invalidAsset()
      apk = asset
    }
    if (apk == null || apk.opt("state") != "uploaded" || apk.opt("browser_download_url") != assetUrl(version)) {
      throw invalidAsset()
    }
    val size = when (val value = apk.opt("size")) {
      is Int -> value.toLong()
      is Long -> value
      else -> throw invalidAsset()
    }
    if (size !in 1L..MAX_APK_BYTES) throw invalidAsset()
    val digest = (apk.opt("digest") as? String)?.takeIf(digestPattern::matches) ?: throw invalidAsset()
    val sha256 = ByteArray(32) { digest.substring(7 + it * 2, 9 + it * 2).toInt(16).toByte() }
    return OtaAsset(version, size, sha256)
  }

  /** Exact repository URL or known GitHub release-CDN path for this repository. No host wildcards. */
  fun permitsDownloadUrl(url: String, asset: OtaAsset): Boolean {
    if (url == asset.url) return true
    if (url.length > 8192) return false
    val uri = try {
      URI.create(url)
    } catch (_: IllegalArgumentException) {
      return false
    }
    if (uri.scheme != "https" || uri.host != uri.rawAuthority || uri.rawFragment != null) return false
    return when (uri.host) {
      "release-assets.githubusercontent.com" -> releaseAssetPath.matches(uri.rawPath)
      "objects.githubusercontent.com" -> legacyAssetPath.matches(uri.rawPath)
      else -> false
    }
  }

  fun isInstalledRelease(installed: OtaPackage): Boolean =
    installed.name == APP_ID && installed.signers.isNotEmpty() &&
      OtaVersion.parse(installed.versionName)?.code?.toLong() == installed.versionCode

  fun trustsArchive(installed: OtaPackage, archive: OtaPackage, version: OtaVersion): Boolean =
    isInstalledRelease(installed) && archive.name == APP_ID &&
      archive.versionName == version.name && archive.versionCode == version.code.toLong() &&
      archive.versionCode > installed.versionCode && archive.signers == installed.signers

  /** Never write more than the exact release size, even if the HTTP response is chunked. */
  fun copyVerified(input: InputStream, output: OutputStream, asset: OtaAsset) {
    val hash = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(64 * 1024)
    var remaining = asset.size
    while (true) {
      val read = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining + 1).toInt())
      if (read == -1) break
      if (read <= 0 || read > remaining) throw wrongSize()
      output.write(buffer, 0, read)
      hash.update(buffer, 0, read)
      remaining -= read
    }
    if (remaining != 0L) throw wrongSize()
    if (!MessageDigest.isEqual(hash.digest(), asset.sha256)) {
      throw OtaFailure("Контрольная сумма APK не совпала. Установка отменена.")
    }
  }

  fun wrongSize() = OtaFailure("Размер APK не совпал с размером релиза. Установка отменена.")

  private fun invalidMetadata() = OtaFailure("GitHub вернул некорректные данные о стабильном релизе HeliWatch.")

  private fun invalidAsset() = OtaFailure("В релизе GitHub нет подходящего APK HeliWatch с размером и SHA-256.")
}
