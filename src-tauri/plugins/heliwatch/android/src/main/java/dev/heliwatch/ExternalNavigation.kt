package dev.heliwatch

import android.content.Intent
import android.net.Uri

/** External navigation never falls back to loading an unsupported scheme in WebView. */
internal object ExternalNavigation {
  const val OPEN_ERROR = "Не удалось открыть ссылку во внешнем приложении. Проверьте, что установлено подходящее приложение."

  fun open(uri: Uri, launch: (Intent) -> Unit, onError: (String) -> Unit): Boolean {
    return try {
      val intent = if (uri.scheme.equals("intent", ignoreCase = true)) {
        val parsed = Intent.parseUri(uri.toString(), Intent.URI_INTENT_SCHEME)
        // A page supplies a URL, not authority to choose a component, action, or URI grants.
        Intent(Intent.ACTION_VIEW, requireNotNull(parsed.data)).apply {
          setPackage(parsed.`package`)
        }
      } else {
        Intent(Intent.ACTION_VIEW, uri)
      }
      intent.addCategory(Intent.CATEGORY_BROWSABLE)
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      launch(intent)
      true
    } catch (_: Exception) {
      // Exception messages can contain the full URL, including private query parameters.
      onError(OPEN_ERROR)
      false
    }
  }
}
