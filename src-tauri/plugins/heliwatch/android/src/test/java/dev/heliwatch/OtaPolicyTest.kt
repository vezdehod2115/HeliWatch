package dev.heliwatch

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class OtaPolicyTest {
  private val current = OtaVersion.parse("0.9.9")!!
  private val next = OtaVersion.parse("0.9.95")!!
  private val assetUrl = "https://github.com/vezdehod2115/HeliWatch/releases/download/v0.9.95/heliwatch-0.9.95.apk"
  private val digest = "ab".repeat(32)

  @Test fun stableVersionIsCanonicalAndEncodableWithoutCollisions() {
    assertEquals(909, current.code)
    assertEquals(995, next.code)
    assertEquals(10000, OtaVersion.parse("1.0.0")?.code)
    assertEquals(2_100_000_000, OtaVersion.parse("210000.0.0")?.code)
    for (invalid in listOf(
      "0.0.0", "v0.9.95", "0.09.95", "00.9.95", "0.9.095", "0.100.0", "0.9.100", "0.9",
      "0.9.95-rc.1", "0.9.95+build", " 0.9.95", "0.9.95\n", "٠.٩.٩٥", "210000.0.1", "214749.0.0",
    )) assertNull(invalid, OtaVersion.parse(invalid))
  }

  @Test fun selectsOnlyTheExactUploadedApkOnANewerStableRelease() {
    val assets = JSONArray().put(apk().put("name", "checksums.txt")).put(apk())
    val json = release(assets).toString()
    val asset = OtaPolicy.selectAsset(json, current.code.toLong())!!
    assertEquals(next, asset.version)
    assertEquals(assetUrl, asset.url)
    assertEquals(17_575_160L, asset.size)
    assertArrayEquals(ByteArray(32) { 0xab.toByte() }, asset.sha256)
    assertNull(OtaPolicy.selectAsset(json, next.code.toLong()))
    assertNull(OtaPolicy.selectAsset(json, OtaVersion.parse("1.0.0")!!.code.toLong()))
  }

  @Test fun rejectsWrongReleaseFlagsOrTagsAndUntrustedAssetMetadata() {
    for (invalid in listOf(
      release().put("draft", true), release().put("prerelease", true), release().put("draft", "false"),
      release().put("tag_name", "0.9.95"), release().put("tag_name", "v0.9.95-rc.1"), release().put("tag_name", "v0.09.95"),
      release(JSONArray()), release(JSONArray().put(apk()).put(apk())),
    )) assertThrows(OtaFailure::class.java) { OtaPolicy.selectAsset(invalid.toString(), 909) }

    for ((key, value) in listOf(
      "name" to "heliwatch-0.9.95-arm64.apk",
      "state" to "new",
      "browser_download_url" to assetUrl.replace("v0.9.95", "v0.9.94"),
      "browser_download_url" to "$assetUrl?name=extra",
      "browser_download_url" to assetUrl.replace("https://github.com", "http://github.com"),
      "size" to "17575160", "size" to 0, "size" to -1, "size" to 8.5, "size" to OtaPolicy.MAX_APK_BYTES + 1,
      "digest" to JSONObject.NULL, "digest" to "sha256:1234", "digest" to "sha512:$digest",
    )) {
      val json = release(JSONArray().put(apk().put(key, value))).toString()
      assertThrows(key, OtaFailure::class.java) { OtaPolicy.selectAsset(json, 909) }
    }
    assertThrows(OtaFailure::class.java) { OtaPolicy.selectAsset("${release()} trailing", 909) }
  }

  @Test fun onlyHttpsGitHubAssetAndExactRepositoryCdnRoutesAreTrusted() {
    val asset = OtaPolicy.selectAsset(release().toString(), 909)!!
    val cdn = "https://release-assets.githubusercontent.com/github-production-release-asset/1460867711/fba3fed9-2521-4513-8be5-ab768475b8f7?sig=123"
    val legacy = cdn.replace("release-assets.githubusercontent.com", "objects.githubusercontent.com")
      .replace("/github-production-release-asset/", "/github-production-release-asset-2e65be/")
    assertTrue(OtaPolicy.permitsDownloadUrl(assetUrl, asset))
    assertTrue(OtaPolicy.permitsDownloadUrl(cdn, asset))
    assertTrue(OtaPolicy.permitsDownloadUrl(legacy, asset))
    for (invalid in listOf(
      cdn.replace("https:", "http:"), cdn.replace("https:", ""),
      cdn.replace("release-assets.githubusercontent.com", "release-assets.githubusercontent.com.attacker.example"),
      cdn.replace("release-assets.githubusercontent.com", "unapproved.githubusercontent.com"),
      cdn.replace("https://", "https://user@"), cdn.replace(".com/", ".com:443/"),
      cdn.replace("1460867711", "731"), cdn.replace("1460867711/", "1460867711/../1460867711/"),
      cdn.replace("1460867711/", "1460867711%2f"), "$cdn#fragment",
      assetUrl.replace("vezdehod2115", "another-owner"), assetUrl.replace("0.9.95", "0.9.94"),
    )) assertFalse(invalid, OtaPolicy.permitsDownloadUrl(invalid, asset))
  }

  @Test fun archiveNeedsExpectedPackageVersionCodeAndExactNonemptySignerSet() {
    val installed = OtaPackage(OtaPolicy.APP_ID, current.name, current.code.toLong(), setOf("a", "b"))
    val archive = OtaPackage(OtaPolicy.APP_ID, next.name, next.code.toLong(), setOf("b", "a"))
    assertTrue(OtaPolicy.trustsArchive(installed, archive, next))
    assertFalse(OtaPolicy.trustsArchive(installed, archive.copy(name = "dev.heliwatch.other"), next))
    assertFalse(OtaPolicy.trustsArchive(installed, archive.copy(versionName = current.name), next))
    assertFalse(OtaPolicy.trustsArchive(installed, archive.copy(versionCode = 996L), next))
    assertFalse(OtaPolicy.trustsArchive(installed, archive.copy(signers = setOf("a")), next))
    assertFalse(OtaPolicy.trustsArchive(installed, archive.copy(signers = setOf("a", "c")), next))
    assertFalse(OtaPolicy.trustsArchive(archive, installed, current))
    assertFalse(OtaPolicy.trustsArchive(archive, archive, next))
    assertFalse(OtaPolicy.trustsArchive(installed.copy(signers = emptySet()), archive.copy(signers = emptySet()), next))
    assertFalse(OtaPolicy.trustsArchive(installed.copy(versionCode = 908L), archive, next))
  }

  @Test fun streamingStopsAtDeclaredSizeAndRequiresExactDigest() {
    val bytes = "apk".toByteArray()
    val asset = OtaAsset(next, bytes.size.toLong(), MessageDigest.getInstance("SHA-256").digest(bytes))
    val output = ByteArrayOutputStream()
    OtaPolicy.copyVerified(ByteArrayInputStream(bytes), output, asset)
    assertArrayEquals(bytes, output.toByteArray())

    val tooLarge = ByteArrayOutputStream()
    assertThrows(OtaFailure::class.java) {
      OtaPolicy.copyVerified(ByteArrayInputStream(bytes + 0.toByte()), tooLarge, asset)
    }
    assertTrue(tooLarge.size() <= asset.size)
    assertThrows(OtaFailure::class.java) {
      OtaPolicy.copyVerified(ByteArrayInputStream(byteArrayOf(1, 2)), ByteArrayOutputStream(), asset)
    }
    val error = assertThrows(OtaFailure::class.java) {
      OtaPolicy.copyVerified(ByteArrayInputStream("bad".toByteArray()), ByteArrayOutputStream(), asset)
    }
    assertTrue(error.message!!.contains("Контрольная сумма"))
  }

  private fun release(assets: JSONArray = JSONArray().put(apk())): JSONObject = JSONObject()
    .put("tag_name", "v0.9.95").put("draft", false).put("prerelease", false).put("assets", assets)

  private fun apk(): JSONObject = JSONObject().put("name", "heliwatch-0.9.95.apk")
    .put("state", "uploaded").put("browser_download_url", assetUrl).put("size", 17_575_160).put("digest", "sha256:$digest")
}
