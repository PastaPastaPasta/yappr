import { useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { DashPayContactsModal } from '@/components/contacts/dashpay-contacts-modal'
import { useDashPayContactsModal } from '@/hooks/use-dashpay-contacts-modal'
import '@/app/globals.css'

function DashPayContactsModalFixture() {
  useEffect(() => {
    useDashPayContactsModal.getState().open()
  }, [])
  return <DashPayContactsModal />
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing fixture root')
createRoot(root).render(<DashPayContactsModalFixture />)
