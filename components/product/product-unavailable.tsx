import Link from 'next/link'
import { PageShell } from '@/components/layout/page-shell'

interface ProductUnavailableProps {
  product: 'store' | 'blog'
}

/** A stable route state for products that are not part of this deployment. */
export function ProductUnavailable({ product }: ProductUnavailableProps) {
  const name = product === 'store' ? 'Store' : 'Blog'
  return (
    <PageShell mainClassName="min-h-screen items-center justify-center px-6 text-center">
      <div>
        <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{name} isn&apos;t available here</h1>
        <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">This feature is not available on this version of Yappr.</p>
        <Link href="/feed" className="mt-5 inline-flex rounded-full bg-yappr-500 px-4 py-2 text-sm font-medium text-white hover:bg-yappr-600">
          Back to feed
        </Link>
      </div>
    </PageShell>
  )
}
