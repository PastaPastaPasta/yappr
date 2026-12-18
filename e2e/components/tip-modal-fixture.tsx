import { useEffect } from 'react'
import { TipModal } from '@/components/post/tip-modal'
import { useTipModal } from '@/hooks/use-tip-modal'

/** The tip modal, open for the signed-in (mocked) identity against mocked tip and profile services. */
export function TipModalFixture() {
  useEffect(() => {
    useTipModal.getState().openForUser({ id: 'component-test-recipient', username: 'recipient.dash' })
  }, [])
  return <TipModal />
}
