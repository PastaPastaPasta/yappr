import Link from 'next/link'
import { PageShell } from '@/components/layout/page-shell'

interface ProductUnavailableProps {
  product: 'store' | 'blog' | 'messages'
}

const TITLES: Record<ProductUnavailableProps['product'], string> = {
  store: 'Store isn\'t available here',
  blog: 'Blog isn\'t available here',
  messages: 'Messages aren\'t available here',
}

/** A stable route state for products that are not part of this deployment. */
export function ProductUnavailable({ product }: ProductUnavailableProps) {
  return (
    <PageShell mainClassName="flex items-center justify-center px-6 py-16 text-center">
      <div>
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{TITLES[product]}</h1>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">This feature is not available on this version of Yappr.</p>
        <Link href="/feed" className="mt-5 inline-flex rounded-full bg-yappr-500 px-4 py-2 text-sm font-medium text-white hover:bg-yappr-600">
          Back to feed
        </Link>
      </div>
    </PageShell>
  )
}
