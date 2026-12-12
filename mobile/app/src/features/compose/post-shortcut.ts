import { useLayoutEffect, useRef } from 'react';

import { useLockState } from '~/features/auth/app-lock';
import { isActionSheetOpen } from '~/ui/action-sheet';

import { onPostShortcut } from '../../../modules/post-shortcut';

/**
 * Ctrl+Enter / Cmd+Enter on a hardware keyboard calls `post` while the composer is the focused
 * screen, as web's compose dialog does (issue #710). `post` keeps its own guards, the Post
 * button's. A composer pushed on top (a failed post's Edit) takes the shortcut over, and it
 * does nothing while the Post button can't be reached: under the app lock or an action sheet
 * (the visibility chooser, Save/Delete draft).
 */
export function usePostShortcut(post: () => void, focused: boolean): void {
  const latest = useRef(post);
  useLayoutEffect(() => {
    latest.current = post;
  });
  useLayoutEffect(() => {
    if (!focused) return undefined;
    return onPostShortcut(() => {
      const { locked, covered } = useLockState.getState();
      if (!locked && !covered && !isActionSheetOpen()) latest.current();
    });
  }, [focused]);
}
