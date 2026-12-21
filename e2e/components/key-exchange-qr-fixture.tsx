import { createRoot } from 'react-dom/client'
import * as Dialog from '@radix-ui/react-dialog'
import { KeyExchangeQR } from '@/components/auth/key-exchange-qr'
import { Modal, ModalTitle } from '@/components/ui/modal'
import { Button } from '@/components/ui/button'
import '@/app/globals.css'

/** Representative 442-byte mainnet App Connect sign-in URI (same length as production `dashpay://connect?v=2&n=m&...`). */
const SAMPLE_CONNECT_URI =
  'dashpay://connect?v=2&n=m&r=AgPoPLkn6F-WrlCpXKO-Icx6N1UTmpQbFdmbAa9P7PDScPiDPHotWKuBbCSukV_iqpRnZYi0Z7oenyskwaPff9t4BVlhcHByAjICAbBZDlkmnGiFrPcdJ9386FGH4syXNsQulYEnzTW-bTjoAAAAC6Q7dAAAAAGi9760AAI6AQKiobSsb-8i6ioaaOgSNkSzV4dfa0EsGBCSgcFG57JxvAAAAAA7msoAAAABove-tAAHcHJvZmlsZQMQppsbT2ZmgUU97Dc0ZnpasgQh-IM8ei1Yq4FsJK6RX-KqlGdliLRnuh6fKyTBo99_23gBBggAAAGhKEJcAA&cb=https%3A%2F%2Fyap.pr%2Fconnect%3Fr%3Dd77dc0da9df83a47755a15c42c5d9db9d7a7fd62000'

const SAMPLE_SIGN_URI = `dashpay://sign?v=2&n=m&exp=1798761600&st=${'A'.repeat(600)}`

function Fixture() {
  const params = new URLSearchParams(window.location.search)
  const dark = params.has('dark')
  const mode = params.get('mode') ?? 'sheet'
  const bytesParam = params.get('bytes')

  document.documentElement.classList.toggle('dark', dark)
  // next-themes sets this in the app; text without its own color follows it.
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'

  const uri = bytesParam
    ? `dashpay://connect?v=2&n=m&r=${'a'.repeat(Math.max(0, Number(bytesParam) - 'dashpay://connect?v=2&n=m&r='.length))}`
    : params.has('sign') ? SAMPLE_SIGN_URI : SAMPLE_CONNECT_URI

  if (mode === 'login') {
    return (
      <div className="fixed inset-0 flex items-center justify-center px-4 bg-black/60">
        <div
          role="dialog"
          aria-label="Sign in to Yappr"
          className="bg-white dark:bg-neutral-900 rounded-2xl shadow-xl w-full max-w-md relative max-h-[90vh] overflow-y-auto px-6 pt-7 pb-6"
        >
          <h1 className="text-2xl font-bold text-center text-gray-900 dark:text-white mb-6">Sign in to Yappr</h1>
          <div className="flex flex-col items-center gap-4">
            <KeyExchangeQR uri={uri} />
          </div>
        </div>
      </div>
    )
  }

  return (
    <Modal open onOpenChange={() => undefined} className="w-[420px] max-w-[90vw] max-h-[90vh] overflow-y-auto">
      <ModalTitle>Approve in your wallet</ModalTitle>
      <Dialog.Description className="text-sm text-gray-600 dark:text-gray-400 mb-4">
        {params.has('sign')
          ? 'Approve adding a messaging key to your account in your Dash wallet.'
          : 'Scan this code with your Dash wallet to sign the request.'}
      </Dialog.Description>
      <KeyExchangeQR uri={uri} />
      <div className="mt-4 flex flex-col gap-2">
        <Button variant="outline" className="w-full">Cancel</Button>
      </div>
    </Modal>
  )
}

const root = document.getElementById('root')
if (!root) throw new Error('Missing fixture root')
createRoot(root).render(<Fixture />)
