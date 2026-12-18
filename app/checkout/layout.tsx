import type { Metadata } from 'next'
import { storefrontIsAvailable } from '@/lib/constants'
import { ProductUnavailable } from '@/components/product/product-unavailable'

export const metadata: Metadata = { title: 'Checkout' }

export default function CheckoutLayout({ children }: { children: React.ReactNode }) {
  return storefrontIsAvailable() ? <>{children}</> : <ProductUnavailable product="store" />
}
