package pr.yap.postshortcut

import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.Menu
import android.view.Window
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Ctrl+Enter / Meta+Enter from a hardware keyboard, sent to JS as `onPostShortcut` while the
 * composer has it on. A focused multiline EditText consumes Enter before Activity.onKeyDown
 * sees it, so the hook wraps the Activity's Window.Callback, which the DecorView asks first.
 * The key down and its key up are swallowed, so no newline is inserted.
 *
 * The wrapper stays on the window once installed and passes everything through while off.
 * It is installed again when an Activity comes to the foreground (a recreated Activity has a
 * new window).
 */
class PostShortcutModule : Module() {
  @Volatile private var enabled = false

  override fun definition() = ModuleDefinition {
    Name("PostShortcut")

    Events("onPostShortcut")

    Function("setEnabled") { on: Boolean ->
      enabled = on
      if (on) install()
    }

    OnActivityEntersForeground {
      if (enabled) install()
    }

    OnDestroy {
      enabled = false
    }
  }

  private fun install() {
    val activity = appContext.currentActivity ?: return
    activity.runOnUiThread {
      val window = activity.window ?: return@runOnUiThread
      val current = window.callback ?: return@runOnUiThread
      // A wrapper left by an earlier React instance (a reload) is inert; wrap it with this one.
      if ((current as? ShortcutCallback)?.owner !== this) window.callback = ShortcutCallback(current)
    }
  }

  private fun isShortcut(event: KeyEvent) =
    (event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER) &&
      (event.isCtrlPressed || event.isMetaPressed)

  private inner class ShortcutCallback(private val inner: Window.Callback) : Window.Callback by inner {
    val owner = this@PostShortcutModule

    // The key up of a swallowed Enter is swallowed too, even if the modifier was let go first.
    private var swallowUp = -1

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
      when (event.action) {
        KeyEvent.ACTION_DOWN -> if (enabled && isShortcut(event)) {
          swallowUp = event.keyCode
          if (event.repeatCount == 0) sendEvent("onPostShortcut")
          return true
        }
        KeyEvent.ACTION_UP -> if (event.keyCode == swallowUp) {
          swallowUp = -1
          return true
        }
      }
      return inner.dispatchKeyEvent(event)
    }

    // Window.Callback default methods, forwarded explicitly so the Activity keeps answering them.
    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>?, menu: Menu?, deviceId: Int) =
      inner.onProvideKeyboardShortcuts(data, menu, deviceId)

    override fun onPointerCaptureChanged(hasCapture: Boolean) = inner.onPointerCaptureChanged(hasCapture)
  }
}
