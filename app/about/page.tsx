'use client'

import type { ComponentType } from 'react'
import Link from 'next/link'
import { blocksAreAvailable, contentLimits } from '@/lib/contract-topology'
import {
  InformationCircleIcon,
  GlobeAltIcon,
  CodeBracketIcon,
  UserGroupIcon,
  ServerStackIcon,
  LockClosedIcon,
  ShoppingBagIcon,
  BellIcon,
  CurrencyDollarIcon,
  BookOpenIcon,
  FlagIcon,
  ScaleIcon,
  ChatBubbleLeftRightIcon,
} from '@heroicons/react/24/outline'
import { InfoPage, InfoSection, Prose } from '@/components/layout/info-page'
import { SupportEmailLink } from '@/components/layout/legal-links'
import { COMMUNITY_RULES_HREF, ISSUES_URL, LEGAL_UPDATED, SOURCE_URL } from '@/lib/legal'
import { moderationHidesOnly } from '@/lib/moderated-contracts'
import { blogIsAvailable, messagesAreAvailable, pollrIsConfigured, storefrontIsAvailable } from '@/lib/constants'

const GITHUB_PATH =
  'M12 2C6.477 2 2 6.477 2 12c0 4.42 2.87 8.17 6.84 9.5.5.08.66-.23.66-.5v-1.69c-2.77.6-3.36-1.34-3.36-1.34-.46-1.16-1.11-1.47-1.11-1.47-.91-.62.07-.6.07-.6 1 .07 1.53 1.03 1.53 1.03.87 1.52 2.34 1.07 2.91.83.09-.65.35-1.09.63-1.34-2.22-.25-4.55-1.11-4.55-4.92 0-1.11.38-2 1.03-2.71-.1-.25-.45-1.29.1-2.64 0 0 .84-.27 2.75 1.02.79-.22 1.65-.33 2.5-.33.85 0 1.71.11 2.5.33 1.91-1.29 2.75-1.02 2.75-1.02.55 1.35.2 2.39.1 2.64.65.71 1.03 1.6 1.03 2.71 0 3.82-2.34 4.66-4.57 4.91.36.31.69.92.69 1.85V21c0 .27.16.59.67.5C19.14 20.16 22 16.42 22 12A10 10 0 0012 2z'

interface Feature {
  title: string
  desc: string
  href?: string
  icon?: ComponentType<{ className?: string }>
}

const FEATURES: Feature[] = [
  { title: 'Posts', desc: `Share your thoughts in up to ${contentLimits().maxLength} characters` },
  { title: 'Profiles', desc: 'Customize your name, bio, avatar, and banner' },
  { title: 'Follow', desc: 'Build your network and see updates from people you follow' },
  { title: 'Likes & Reposts', desc: 'Engage with content you enjoy' },
  ...(pollrIsConfigured() ? [{ title: 'Polls', desc: 'Ask a question and let people vote' }] : []),
  ...(messagesAreAvailable() ? [{ title: 'Encrypted Messages', desc: 'One-to-one and group conversations, encrypted end-to-end' }] : []),
  { title: 'Private Feeds', desc: 'Encrypted posts for the followers you approve', href: '/about/private-feeds', icon: LockClosedIcon },
  ...(storefrontIsAvailable() ? [{ title: 'Store', desc: 'Create a storefront, list items, and get paid directly', href: '/store', icon: ShoppingBagIcon }] : []),
  ...(blogIsAvailable() ? [{ title: 'Blog', desc: 'Write long-form posts with your own blog', href: '/blog', icon: BookOpenIcon }] : []),
  { title: 'Tips', desc: 'Send tips straight to the people you appreciate', icon: CurrencyDollarIcon },
  { title: 'Notifications', desc: 'Tabbed alerts with unread indicators and preferences', icon: BellIcon },
  { title: 'Bookmarks', desc: 'Save posts to revisit later (bookmarks are public)' },
  blocksAreAvailable()
    ? { title: 'Blocking & Reporting', desc: 'Control what you see, and report what breaks the rules', icon: FlagIcon }
    : { title: 'Reporting', desc: 'Report what breaks the rules', icon: FlagIcon },
]

const RESOURCES = [
  { href: 'https://dashplatform.readme.io', title: 'Dash Platform Docs', desc: 'Learn about the underlying technology' },
  { href: 'https://www.dash.org', title: 'Dash.org', desc: 'The Dash cryptocurrency project' },
]

function FeatureCard({ feature }: { feature: Feature }) {
  const card = (
    <div className="bg-gray-50 dark:bg-gray-950 rounded-lg p-4">
      <div className="flex items-center gap-2">
        {feature.icon && <feature.icon className="h-4 w-4 text-yappr-500" />}
        <h3 className="font-medium text-gray-900 dark:text-gray-100">{feature.title}</h3>
      </div>
      <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{feature.desc}</p>
    </div>
  )
  return feature.href ? (
    <Link href={feature.href} className="block hover:ring-2 hover:ring-yappr-500 rounded-lg transition-shadow">
      {card}
    </Link>
  ) : (
    <div>{card}</div>
  )
}

export default function AboutPage() {
  return (
    <InfoPage icon={InformationCircleIcon} title="About Yappr" subtitle="Decentralized social media on Dash Platform" updated={LEGAL_UPDATED}>
      <InfoSection title="What is Yappr?">
        <Prose>
          Yappr is open-source software for using Dash Platform, a decentralized system. Your identity, posts and connections live
          on a public network, signed with your keys. Yappr has no centralized moderation, and its authors cannot change, remove
          or recover your data on the network.
        </Prose>
      </InfoSection>

      <InfoSection title="How It Works" icon={GlobeAltIcon}>
        <Prose className="space-y-3">
          <p>When you use Yappr, you&apos;re interacting directly with Dash Platform:</p>
          <ul className="space-y-2 list-disc list-inside">
            <li>
              <strong>Your identity</strong> is an account on Dash Platform with its own ID and keys. Your private keys prove it&apos;s
              you, so keep them safe: nobody can recover them for you.
            </li>
            <li>
              <strong>Your posts</strong> are documents stored on the blockchain, signed with your private key to prove you created them.
            </li>
            <li>
              <strong>Your username</strong> comes from DPNS (Dash Platform Name Service), mapping a human-readable name to your identity.
            </li>
            <li>
              <strong>Social actions</strong> like follows, likes, and reposts are all blockchain documents that anyone can verify.
            </li>
          </ul>
        </Prose>
      </InfoSection>

      <section>
        <h2 className="text-xl font-semibold mb-4">Key Features</h2>
        <div className="grid md:grid-cols-2 gap-4">
          {FEATURES.map((feature) => (
            <FeatureCard key={feature.title} feature={feature} />
          ))}
        </div>
      </section>

      <InfoSection title="No Central Server" icon={ServerStackIcon}>
        <Prose>
          Yappr has no backend servers. This website is a client application that runs entirely in your browser and connects
          directly to Dash Platform&apos;s network of nodes. If this website went offline, your data would still exist on Dash
          Platform, and other applications could read it. The <Link href="/privacy" className="underline">Privacy Policy</Link> lists
          the few outside services the app does use, such as hosting and image loading.
        </Prose>
      </InfoSection>

      <InfoSection title="Moderated in the Open" icon={ScaleIcon}>
        <Prose className="space-y-3">
          <p>
            {["social", ...(blogIsAvailable() ? ['blog'] : []), ...(storefrontIsAvailable() ? ['storefront'] : [])].join(', ')} contracts have on-chain moderation teams, elected by the community through
            masternode votes. These teams are independent of Yappr.{' '}
            {moderationHidesOnly()
              ? 'Moderators can hide content from Yappr’s feeds, warn accounts, and restrict an account so its new posts stay out of the feeds. Each team publishes a charter listing the reasons it acts on, and every action is public and records a reason. Moderators can’t delete anything: hidden content stays on the network.'
              : 'Moderators can remove content and warn, suspend or ban accounts, but only for a reason listed in their team’s published charter, and every removal, warning, suspension or ban leaves a public record.'}
          </p>
          <p>
            Use Report where available to publish a report for the elected team{blocksAreAvailable() ? ', or block anyone to control what you see' : ''}.
            Read the{' '}
            <Link href={COMMUNITY_RULES_HREF} className="underline">Community Rules</Link>.
          </p>
        </Prose>
      </InfoSection>

      <InfoSection title="Public Source Code" icon={CodeBracketIcon}>
        <Prose className="mb-4">
          Yappr&apos;s source code is public on GitHub. Anyone can read it, check what the app does, and suggest improvements.
          Transparency builds trust.
        </Prose>
        <a
          href={SOURCE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 px-4 py-2 bg-gray-900 dark:bg-gray-100 text-white dark:text-gray-900 rounded-lg hover:opacity-90 transition-opacity text-sm font-medium"
        >
          <svg className="h-4 w-4" fill="currentColor" viewBox="0 0 24 24">
            <path fillRule="evenodd" clipRule="evenodd" d={GITHUB_PATH} />
          </svg>
          View on GitHub
        </a>
      </InfoSection>

      <InfoSection title="Community Driven" icon={UserGroupIcon}>
        <Prose>
          Yappr is a community project with no ads. It exists because people believe in social media that users
          actually own. Contributions, feedback, and ideas are always welcome.
        </Prose>
      </InfoSection>

      <InfoSection title="Contact" icon={ChatBubbleLeftRightIcon}>
        <Prose className="space-y-2">
          <p>
            General questions: <SupportEmailLink />.
          </p>
          <p>
            Found a bug or have an idea?{' '}
            <a href={ISSUES_URL} target="_blank" rel="noopener noreferrer" className="underline">Open an issue on GitHub</a>.
          </p>
          <p>
            <Link href="/terms" className="underline">Terms</Link> · <Link href="/privacy" className="underline">Privacy</Link> ·{' '}
            <Link href="/cookies" className="underline">Cookies</Link>
          </p>
        </Prose>
      </InfoSection>

      <section>
        <h2 className="text-xl font-semibold mb-4">Resources</h2>
        <div className="grid md:grid-cols-2 gap-4">
          {RESOURCES.map((r) => (
            <a
              key={r.href}
              href={r.href}
              target="_blank"
              rel="noopener noreferrer"
              className="block bg-gray-50 dark:bg-gray-950 rounded-lg p-4 hover:bg-gray-100 dark:hover:bg-gray-900 transition-colors"
            >
              <h3 className="font-medium text-gray-900 dark:text-gray-100">{r.title}</h3>
              <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">{r.desc}</p>
            </a>
          ))}
        </div>
      </section>
    </InfoPage>
  )
}
