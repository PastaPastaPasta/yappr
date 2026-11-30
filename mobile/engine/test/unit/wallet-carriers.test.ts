import { afterEach, describe, expect, it, vi } from 'vitest'
import { platformInfo } from '../../src/dto/capabilities'

afterEach(() => vi.unstubAllEnvs())

describe('capabilities.walletCarriers', () => {
  it.each(['both', 'dash-key', 'dashpay', ''])('is dashpay alone on App Connect builds, whatever the web carrier setting (%j)', (carrier) => {
    vi.stubEnv('NEXT_PUBLIC_LOGIN_PROTOCOL', 'app-connect')
    vi.stubEnv('NEXT_PUBLIC_APP_CONNECT_CARRIER', carrier)
    expect(platformInfo().capabilities.walletCarriers).toEqual(['dashpay'])
  })

  it('is dash-key for the legacy key exchange', () => {
    vi.stubEnv('NEXT_PUBLIC_LOGIN_PROTOCOL', 'legacy')
    expect(platformInfo().capabilities.walletCarriers).toEqual(['dash-key'])
  })
})
