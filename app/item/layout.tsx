import type { Metadata } from 'next'
import { storefrontIsAvailable } from '@/lib/constants'
import { ProductUnavailable } from '@/components/product/product-unavailable'

export const metadata: Metadata = { title: 'Item' }

export default function ItemLayout({ children }: { children: React.ReactNode }) {
  return storefrontIsAvailable() ? <>{children}</> : <ProductUnavailable product="store" />
}
