import { unifiedProfileService as real } from '../../../lib/services/unified-profile-service'
import { profileMock } from '../mocks'
export * from '../../../lib/services/unified-profile-service'

// The avatar recipes and limits are the real service's; every read and write of a profile is mocks.tsx.
export const unifiedProfileService = Object.assign(Object.create(real) as typeof real, profileMock)
