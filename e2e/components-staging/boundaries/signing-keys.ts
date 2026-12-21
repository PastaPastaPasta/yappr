import { dashProfileSigning } from '../mocks'
export * from '../../../lib/auth/signing-keys'

// Whether the session may edit the Dash profile is the fixture's answer (`dashkey=`); every other export is the real one.
export const sessionSigning = async () => dashProfileSigning.answer
