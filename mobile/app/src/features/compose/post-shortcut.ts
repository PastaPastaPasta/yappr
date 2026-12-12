import { useLayoutEffect, useRef } from 'react';

import { useLockState } from '~/features/auth/app-lock';

import { onPostShortcut } from '../../../modules/post-shortcut';

/**
 * Ctrl+Enter / Cmd+Enter on a hardware keyboard calls `post` while the composer is mounted,
 * as web's compose dialog does (issue #710). `post` keeps its own guards, the Post button's.
 * The composer stays mounted under the app lock, so the shortcut does nothing while it is up.
 */
export function usePostShortcut(post: () => void): void {
  const latest = useRef(post);
  useLayoutEffect(() => {
    latest.current = post;
  });
  useLayoutEffect(
    () =>
      onPostShortcut(() => {
        const { locked, covered } = useLockState.getState();
        if (!locked && !covered) latest.current();
      }),
    [],
  );
}
