import type { Metadata } from 'next'
import { storefrontIsAvailable } from '@/lib/constants'
import { ProductUnavailable } from '@/components/product/product-unavailable'

export const metadata: Metadata = { title: 'Cart' }

export default function CartLayout({ children }: { children: React.ReactNode }) {
  return storefrontIsAvailable() ? <>{children}</> : <ProductUnavailable product="store" />
}
