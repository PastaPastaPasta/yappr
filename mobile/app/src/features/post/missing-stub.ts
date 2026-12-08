import type { MissingTargetDTO } from '@engine/api';

import { useMissingStates } from '~/features/thread/use-thread';
import type { MissingStub } from '~/ui/post/PostCard';

/**
 * Why one missing post is gone (`moderation.missingStates`, web
 * `RemovedPostStub`): removed by the moderators with their reason, or deleted
 * by its author. Undefined until the lookup answers, and without a target.
 */
export function useMissingStub(target: MissingTargetDTO | undefined): MissingStub | undefined {
  const { data } = useMissingStates(target ? [target] : []);
  return target ? data?.[target.id] : undefined;
}
