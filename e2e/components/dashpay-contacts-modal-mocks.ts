import type { DashPayContact, UnfollowedContactsResult } from '@/lib/services/dashpay-contacts-service'

export type { DashPayContact, UnfollowedContactsResult }

type FollowResult = { success: boolean; error?: string }

let pendingFollows: Array<(result: FollowResult) => void> = []

const CONTACTS: DashPayContact[] = [
  {
    identityId: 'contact-alice',
    displayName: 'Alice Rivera',
    username: 'alicerivera.dash',
    avatarUrl: '',
    isFollowedOnYappr: false,
    contactRequestDate: new Date('2026-01-01T00:00:00Z'),
  },
  {
    identityId: 'contact-bob',
    displayName: 'Bob Chen',
    username: 'bobchen.dash',
    avatarUrl: '',
    isFollowedOnYappr: false,
    contactRequestDate: new Date('2026-01-02T00:00:00Z'),
  },
]

declare global {
  interface Window {
    contactsTest: {
      resolveNext: (result?: FollowResult) => void
    }
  }
}

window.contactsTest = {
  resolveNext: (result = { success: true }) => {
    const resolve = pendingFollows.shift()
    resolve?.(result)
  },
}

export const dashPayContactsService = {
  getUnfollowedContacts: async (): Promise<UnfollowedContactsResult> => {
    pendingFollows = []
    return {
      contacts: CONTACTS.map((contact) => ({ ...contact })),
      totalMutualContacts: 4,
      alreadyFollowedCount: 2,
    }
  },
}

export const followService = {
  followUser: async (): Promise<FollowResult> => new Promise((resolve) => {
    pendingFollows.push(resolve)
  }),
}
