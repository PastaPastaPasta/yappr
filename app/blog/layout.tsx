import type { Metadata } from 'next'
import { blogIsAvailable } from '@/lib/constants'
import { ProductUnavailable } from '@/components/product/product-unavailable'

export const metadata: Metadata = { title: 'Blog' }

export default function BlogLayout({ children }: { children: React.ReactNode }) {
  return blogIsAvailable() ? <>{children}</> : <ProductUnavailable product="blog" />
}
