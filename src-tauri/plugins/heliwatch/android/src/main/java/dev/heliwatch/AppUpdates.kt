package dev.heliwatch

import android.app.Activity
import android.content.ClipData
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.provider.Settings
import android.util.Log
import androidx.core.content.FileProvider
import androidx.core.content.pm.PackageInfoCompat
import androidx.webkit.WebViewFeature
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal class AppUpdates(private val activity: Activity) {
  private val context = activity.applicationContext
  private val pm get() = context.packageManager
  private val authority get() = "${context.packageName}.heliwatch-updates"

  fun check(invoke: Invoke) = submit(invoke) {
    if (!supported()) return@submit Outcome(status("unsupported"))
    requireOriginAwareIpc()
    val release = OtaNetwork.latest(installedPackage().versionCode)
    if (release == null) Outcome(status("current")) else Outcome(
      status("available").put("version", release.version.name).put("size", release.size),
    )
  }

  fun install(invoke: Invoke) = submit(invoke) {
    if (!supported()) throw OtaFailure("Установка обновлений недоступна для этой сборки HeliWatch.")
    requireOriginAwareIpc()
    val expected = OtaVersion.parse(invoke.getArgs().opt("version") as? String)
      ?: throw OtaFailure("Неверная версия обновления. Проверьте обновления снова.")
    val installed = installedPackage()
    // Do not rely on the offer previously displayed by JS or accept a URL/path from it.
    val release = OtaNetwork.latest(installed.versionCode)
    if (release == null || release.version != expected) {
      throw OtaFailure("Доступная версия изменилась. Проверьте обновления снова.")
    }
    if (!pm.canRequestPackageInstalls()) return@submit permissionSettings()

    val apk = prepareApk(release, installed)
    try {
      // The user could have revoked permission while the APK was downloading.
      if (!pm.canRequestPackageInstalls()) {
        discard(apk.file)
        return@submit permissionSettings()
      }
      @Suppress("DEPRECATION") // Opens the normal Android approval UI on API 26+.
      val intent = Intent(Intent.ACTION_INSTALL_PACKAGE)
        .setDataAndType(apk.uri, APK_MIME)
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        .apply { clipData = ClipData.newRawUri("HeliWatch", apk.uri) }
      Outcome(
        status("installer-opened"),
        systemIntent(intent, "Системный установщик Android недоступен."),
        apk,
      )
    } catch (error: Exception) {
      discard(apk.file)
      throw error
    }
  }

  private fun supported(): Boolean =
    Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
      context.packageName == OtaPolicy.APP_ID &&
      (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) == 0 &&
      Build.SUPPORTED_ABIS.firstOrNull() == "arm64-v8a" && Process.is64Bit()

  private fun requireOriginAwareIpc() {
    // Wry's legacy JavascriptInterface cannot attest the IPC sender's frame origin.
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      throw OtaFailure("Обновите Android System WebView или Chrome и повторите попытку.")
    }
  }

  private fun installedPackage(): OtaPackage {
    @Suppress("DEPRECATION")
    val installed = pm.getPackageInfo(context.packageName, signatureFlags()).identity()
    if (!OtaPolicy.isInstalledRelease(installed)) {
      throw OtaFailure("Не удалось подтвердить версию и подпись установленного HeliWatch.")
    }
    return installed
  }

  private fun prepareApk(release: OtaAsset, installed: OtaPackage): SharedApk {
    // Keep this outside cacheDir: the separate camera provider maps that entire directory.
    val root = privateDir(context.filesDir.canonicalFile, UPDATE_DIR)
    val staging = privateDir(root, "staging")
    val ready = privateDir(root, "ready")
    // Death during download leaves only a private staging file; a new attempt starts clean.
    clear(staging) { it.delete() }
    clear(ready, ::discard)
    val partial = File.createTempFile("heliwatch-${release.version.name}-", ".apk", staging)
    var published: File? = null
    try {
      OtaNetwork.download(release, partial)
      @Suppress("DEPRECATION")
      val archive = pm.getPackageArchiveInfo(partial.absolutePath, signatureFlags())?.identity()
      if (archive == null || !OtaPolicy.trustsArchive(installed, archive, release.version)) {
        throw OtaFailure("Пакет, версия или подпись APK не совпадают с HeliWatch. Установка отменена.")
      }
      val verified = File(ready, partial.name)
      Files.move(partial.toPath(), verified.toPath(), StandardCopyOption.ATOMIC_MOVE)
      published = verified
      return SharedApk(verified, uriFor(verified))
    } catch (error: Exception) {
      published?.let(::discard)
      throw error
    } finally {
      partial.delete()
    }
  }

  private fun privateDir(parent: File, name: String): File {
    val dir = File(parent, name)
    if (dir.canonicalFile != dir.absoluteFile || (!dir.isDirectory && !dir.mkdir())) throw storageFailure()
    return dir
  }

  private fun clear(dir: File, dispose: (File) -> Unit) {
    val entries = dir.listFiles() ?: throw storageFailure()
    entries.forEach(dispose)
    if (dir.list()?.isEmpty() != true) throw storageFailure()
  }

  private fun uriFor(file: File): Uri = FileProvider.getUriForFile(context, authority, file)

  private fun discard(file: File) {
    // Only a previously verified APK could have been granted. Do not reuse its URI.
    runCatching { context.revokeUriPermission(uriFor(file), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
    if (!file.delete() && file.exists()) Log.w(TAG, "Не удалось удалить временный APK обновления")
  }

  private fun permissionSettings(): Outcome {
    val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.fromParts("package", OtaPolicy.APP_ID, null))
    return Outcome(
      status("permission-required"),
      systemIntent(intent, "Не удалось открыть разрешение Android на установку из этого источника."),
    )
  }

  private fun systemIntent(intent: Intent, unavailable: String): Intent {
    @Suppress("DEPRECATION")
    val handler = pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY)
      .firstOrNull { it.activityInfo?.exported == true }?.activityInfo
      ?: throw OtaFailure(unavailable)
    return intent.setComponent(ComponentName(handler.packageName, handler.name))
  }

  private fun submit(invoke: Invoke, work: () -> Outcome) {
    if (!busy.compareAndSet(false, true)) {
      invoke.reject("Обновление уже проверяется или скачивается. Дождитесь завершения.")
      return
    }
    worker.execute {
      var outcome: Outcome? = null
      var handedOff = false
      try {
        val ready = work()
        outcome = ready
        if (ready.intent == null) {
          invoke.resolve(ready.result)
        } else {
          handedOff = main.post { launch(invoke, ready) }
          if (!handedOff) throw closedWindow()
        }
      } catch (error: Exception) {
        outcome?.apk?.let { discard(it.file) }
        reject(invoke, error)
      } finally {
        if (!handedOff) busy.set(false)
      }
    }
  }

  private fun launch(invoke: Invoke, outcome: Outcome) {
    var opened = false
    try {
      if (activity.isDestroyed || activity.isFinishing || !activity.hasWindowFocus()) throw closedWindow()
      activity.startActivity(requireNotNull(outcome.intent))
      opened = true
      invoke.resolve(outcome.result)
    } catch (error: Exception) {
      reject(invoke, error, "Не удалось открыть системное окно Android. Повторите попытку.")
    } finally {
      val apk = outcome.apk
      if (!opened && apk != null) {
        worker.execute {
          try {
            discard(apk.file)
          } finally {
            busy.set(false)
          }
        }
      } else {
        busy.set(false)
      }
    }
  }

  private fun reject(invoke: Invoke, error: Exception, fallback: String = "Не удалось подготовить обновление HeliWatch. Повторите попытку.") {
    if (error !is OtaFailure) Log.w(TAG, "Ошибка обновления: ${error.javaClass.simpleName}")
    invoke.reject(if (error is OtaFailure) error.message else fallback)
  }

  private data class Outcome(val result: JSObject, val intent: Intent? = null, val apk: SharedApk? = null)
  private data class SharedApk(val file: File, val uri: Uri)

  private companion object {
    const val TAG = "HeliWatchOTA"
    const val UPDATE_DIR = "heliwatch-ota"
    const val APK_MIME = "application/vnd.android.package-archive"
    // A process-wide gate prevents queuing or racing a check/install during Activity recreation.
    val busy = AtomicBoolean()
    val worker = Executors.newSingleThreadExecutor { Thread(it, "HeliWatch OTA") }
    val main = Handler(Looper.getMainLooper())

    fun status(value: String): JSObject = JSObject().put("status", value)
    fun closedWindow() = OtaFailure("Вернитесь в HeliWatch и снова нажмите «Установить».")
    fun storageFailure() = OtaFailure("Не удалось очистить временные файлы обновления. Проверьте свободное место.")

    @Suppress("DEPRECATION")
    fun signatureFlags(): Int = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
      PackageManager.GET_SIGNING_CERTIFICATES
    } else {
      PackageManager.GET_SIGNATURES
    }

    @Suppress("DEPRECATION")
    fun PackageInfo.identity(): OtaPackage {
      // Compare current signer sets, not the signing history or just one matching certificate.
      val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) signingInfo?.apkContentsSigners else signatures
      return OtaPackage(packageName, versionName, PackageInfoCompat.getLongVersionCode(this),
        signatures.orEmpty().map { it.toCharsString() }.toSet())
    }
  }
}
