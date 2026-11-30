package dev.heliwatch

import android.app.Activity
import android.util.Log
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin

/**
 * Kotlin-плагин heliwatch.
 *
 * Tauri сам проксирует `invoke('plugin:heliwatch|site_load')` в метод `siteLoad`
 * (snake_case → lowerCamelCase) и проверяет ACL по сгенерированным permissions.
 * `load(webView)` вызывается, когда Tauri-WebView уже создан и стоит в окне —
 * здесь мы и собираем контейнер из двух WebView.
 */
@TauriPlugin
class HeliWatchPlugin(
  private val hostActivity: Activity,
) : Plugin(hostActivity) {

  override fun load(webView: WebView) {
    Log.i("HeliWatch", "plugin load: begin")
    HeliWatchBridge.attach(hostActivity, webView, this)
    Log.i("HeliWatch", "plugin load: done")
  }

  override fun onPause(activity: AppCompatActivity) {
    HeliWatchBridge.onActivityPause()
  }

  override fun onResume(activity: AppCompatActivity) {
    HeliWatchBridge.onActivityResume()
  }

  override fun onStop(activity: AppCompatActivity) {
    HeliWatchBridge.onActivityStop()
  }

  override fun onDestroy(activity: AppCompatActivity) {
    HeliWatchBridge.destroy(activity)
  }

  /** React подписался на события? Нужно, чтобы не терять самые ранние из них. */
  fun hasSiteListener(): Boolean = hasListener(EVENT)

  @Command
  fun siteInit(invoke: Invoke) {
    val hook = invoke.getArgs().getString("hook", null)
    if (hook.isNullOrBlank()) {
      invoke.reject("site_init: пустой hook")
      return
    }
    HeliWatchBridge.setHookSource(hook)
    invoke.resolve(JSObject().put("ok", true))
  }

  @Command
  fun siteLoad(invoke: Invoke) = onMain(invoke) {
    val url = invoke.getArgs().getString("url", null)
    if (url.isNullOrBlank()) {
      invoke.reject("site_load: пустой url")
      return@onMain
    }
    HeliWatchBridge.loadUrl(url)
    invoke.resolve()
  }

  @Command
  fun siteNav(invoke: Invoke) {
    val action = invoke.getArgs().getString("action", null)
    if (action.isNullOrBlank()) {
      invoke.reject("site_nav: пустое действие")
      return
    }
    HeliWatchBridge.navigate(action)
    invoke.resolve()
  }

  @Command
  fun siteCmd(invoke: Invoke) {
    HeliWatchBridge.runPageCommand(invoke.getArgs().getJSObject("cmd"))
    invoke.resolve()
  }

  @Command
  fun siteRegions(invoke: Invoke) {
    HeliWatchBridge.updateRegions(invoke.getArgs().getJSObject("payload"))
    invoke.resolve()
  }

  @Command
  fun siteInfo(invoke: Invoke) {
    invoke.resolve(HeliWatchBridge.info())
  }

  // ---------- Фоновое воспроизведение и PiP ----------

  @Command
  fun pipUpdate(invoke: Invoke) = onMain(invoke) {
    HeliWatchBridge.updatePip(invoke.getArgs().getJSObject("state"))
    invoke.resolve()
  }

  @Command
  fun pipEnter(invoke: Invoke) = onMain(invoke) {
    HeliWatchBridge.enterPip { invoke.resolve(it) }
  }

  @Command
  fun sessionStart(invoke: Invoke) = onMain(invoke) {
    invoke.resolve(HeliWatchBridge.startSession(hostActivity, invoke.getArgs().getJSObject("state")))
  }

  @Command
  fun sessionUpdate(invoke: Invoke) = onMain(invoke) {
    HeliWatchBridge.updateSession(invoke.getArgs().getJSObject("state"))
    invoke.resolve()
  }

  @Command
  fun sessionStop(invoke: Invoke) = onMain(invoke) {
    HeliWatchBridge.stopSession(invoke.getArgs().getString("code", null))
    invoke.resolve()
  }

  @Command
  fun sessionInfo(invoke: Invoke) = onMain(invoke) {
    invoke.resolve(HeliWatchBridge.sessionInfo())
  }

  @Command
  fun keepScreenOn(invoke: Invoke) = onMain(invoke) {
    HeliWatchBridge.setKeepScreenOn(invoke.getArgs().getBoolean("on", false))
    invoke.resolve()
  }

  /** SessionState and PiP must be serialized with Activity, Service and media callbacks. */
  private fun onMain(invoke: Invoke, command: () -> Unit) {
    hostActivity.runOnUiThread {
      if (hostActivity.isDestroyed) {
        invoke.reject("Окно HeliWatch закрыто")
        return@runOnUiThread
      }
      try {
        command()
      } catch (error: Exception) {
        Log.e("HeliWatch", "Room command failed: ${invoke.command}", error)
        invoke.reject(error.message ?: "Команда не выполнена")
      }
    }
  }

  companion object {
    const val EVENT = "site-event"
  }
}
