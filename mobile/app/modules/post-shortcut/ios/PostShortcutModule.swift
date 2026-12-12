import ExpoModulesCore
import UIKit

/// Cmd+Return and Ctrl+Return from a hardware keyboard, sent to JS as `onPostShortcut` while
/// the composer has it on. The key commands go on the key window's root view controller, which
/// every responder chain in that window reaches (a presented modal's chain runs through the
/// controller that presented it). UIKit matches key commands before the focused text view
/// inserts the Return, so no newline lands in the post.
public class PostShortcutModule: Module {
  fileprivate static weak var active: PostShortcutModule?

  private weak var host: UIViewController?
  private lazy var commands: [UIKeyCommand] = {
    let modifiers: [UIKeyModifierFlags] = [.command, .control]
    return modifiers.map { flags in
      let command = UIKeyCommand(
        title: "Post",
        action: #selector(UIResponder.yapprPostShortcut(_:)),
        input: "\r",
        modifierFlags: flags
      )
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
  }()

  public func definition() -> ModuleDefinition {
    Name("PostShortcut")

    Events("onPostShortcut")

    Function("setEnabled") { (on: Bool) in
      DispatchQueue.main.async { on ? self.attach() : self.detach() }
    }

    OnDestroy {
      DispatchQueue.main.async { self.detach() }
    }
  }

  fileprivate func fire() {
    sendEvent("onPostShortcut")
  }

  private func attach() {
    let window = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap { $0.windows }
      .first { $0.isKeyWindow }
    guard let root = window?.rootViewController else { return }
    if host !== root { detach() }
    if host == nil { commands.forEach { root.addKeyCommand($0) } }
    host = root
    PostShortcutModule.active = self
  }

  private func detach() {
    if let host {
      commands.forEach { host.removeKeyCommand($0) }
    }
    host = nil
    if PostShortcutModule.active === self { PostShortcutModule.active = nil }
  }
}

extension UIResponder {
  /// The key commands' action. UIKit sends it to the first responder that answers it, which is
  /// the focused text view itself, so every responder answers it and hands it to the module.
  @objc fileprivate func yapprPostShortcut(_ sender: UIKeyCommand) {
    PostShortcutModule.active?.fire()
  }
}
