/**
 * Where the write suite and the Maestro peer (harness/e2e-peer.ts) write, and
 * why the suite skips. Writes go to pool identities on one of WRITE_ENV_FILES
 * only: sakura's devnet, or the testnet set kept for the mobile write suite
 * (.env.testnet-e2e). Never the release set in .env.testnet (ADR-001 E6).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { poolUnavailableReason } from '../../../harness/pool'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..')

export const WRITE_ENV_FILES = ['.env.devnet', '.env.testnet-e2e'] as const

/** The env file to write against: `E2E_ENV_FILE`, default `.env.devnet`. Throws on any other file. */
export function writeEnvFile(): string {
  const file = process.env.E2E_ENV_FILE || '.env.devnet'
  if (!(WRITE_ENV_FILES as readonly string[]).includes(file)) {
    throw new Error(`E2E_ENV_FILE must be one of ${WRITE_ENV_FILES.join(', ')}, not ${file}: writes never go to the release set`)
  }
  return file
}

/** The write env file's NEXT_PUBLIC_* values (KEY=VALUE lines, `#` comments, optional quotes), as build.mjs reads them. */
export function writeEnv(): Record<string, string> {
  const env: Record<string, string> = {}
  for (const raw of readFileSync(path.join(root, writeEnvFile()), 'utf8').split('\n')) {
    const line = raw.trim()
    const eq = line.indexOf('=')
    if (!line || line.startsWith('#') || eq <= 0) continue
    const key = line.slice(0, eq).trim()
    const value = line.slice(eq + 1).trim().replace(/^(['"])(.*)\1$/, '$2')
    if (key.startsWith('NEXT_PUBLIC_')) env[key] = value
  }
  return env
}

/** Poll a ticket until it leaves `pending` (every 500 ms, up to 2 minutes). */
export async function pollSettled<T extends { state: string }>(get: (id: string) => T | null | Promise<T | null>, ticketId: string): Promise<T> {
  for (let i = 0; i < 240; i++) {
    const ticket = await get(ticketId)
    if (ticket && ticket.state !== 'pending') return ticket
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  throw new Error(`ticket ${ticketId} still pending after 120 s`)
}

/**
 * The SDK's quorum keys are fetched once, when it is built, and sakura forms
 * a quorum every ~4 minutes, so a proof signed by one newer than the SDK
 * fails "Quorum not found in cache" until lib rebuilds the SDK. lib's SDK
 * wrapper retries facade reads through the gap (lib/services/sdk-read-retry.ts);
 * these direct calls retry here. Only that failure is retried (3 times, 5 s apart); anything
 * else throws.
 */
export async function retryQuorum<T>(call: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call()
    } catch (error) {
      if (attempt >= 3 || !isQuorumMiss(error)) throw error
      await new Promise(resolve => setTimeout(resolve, 5_000))
    }
  }
}

export const isQuorumMiss = (error: unknown): boolean =>
  /Quorum not found in cache/i.test(error instanceof Error ? `${error.message} ${(error as { stderr?: unknown }).stderr ?? ''}` : String(error))

/**
 * Why the contract write suite (this Vitest project) cannot run here, or null when it can.
 * It runs on sakura only: its sessions, slots and DM keys are devnet's. The testnet set serves
 * the Maestro peer alone (peerSkipReason).
 */
export function writeSuiteSkipReason(): string | null {
  const file = writeEnvFile()
  if (file !== '.env.devnet') return `the contract write suite runs on sakura (.env.devnet) only; ${file} serves the Maestro peer`
  return peerSkipReason()
}

/** Why the Maestro peer (harness/e2e-peer.ts) cannot write here, or null when it can. */
export function peerSkipReason(): string | null {
  const env = writeEnv()
  if (env.NEXT_PUBLIC_NETWORK === 'devnet') {
    const devnet = env.NEXT_PUBLIC_DEVNET_NAME ?? '(none)'
    if (!devnet.startsWith('sakura')) {
      return `W-SAKURA has not landed: .env.devnet names devnet ${devnet}, and sakura has no Yappr contracts yet`
    }
  }
  return poolUnavailableReason()
}
