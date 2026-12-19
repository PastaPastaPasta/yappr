import type { Metadata } from 'next'
import { messagesAreAvailable } from '@/lib/constants'
import { ProductUnavailable } from '@/components/product/product-unavailable'

export const metadata: Metadata = { title: 'Messages' }

export default function MessagesLayout({ children }: { children: React.ReactNode }) {
  return messagesAreAvailable() ? <>{children}</> : <ProductUnavailable product="messages" />
}
