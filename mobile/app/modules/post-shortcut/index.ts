import { requireOptionalNativeModule, type NativeModule } from 'expo';

type Events = { onPostShortcut: () => void };

declare class PostShortcutModule extends NativeModule<Events> {
  setEnabled(on: boolean): void;
}

/** Both platforms (ios/, android/). Missing in an older dev client, where the shortcut does nothing. */
const native = requireOptionalNativeModule<PostShortcutModule>('PostShortcut');

let listeners = 0;

/**
 * Ctrl+Enter or Cmd+Enter from a hardware keyboard calls `listener`, and the key does not
 * insert a newline. The keys are caught only while someone listens. Returns the unsubscribe.
 */
export function onPostShortcut(listener: () => void): () => void {
  if (!native) return () => undefined;
  const subscription = native.addListener('onPostShortcut', listener);
  if (listeners++ === 0) native.setEnabled(true);
  return () => {
    subscription.remove();
    if (--listeners === 0) native.setEnabled(false);
  };
}
