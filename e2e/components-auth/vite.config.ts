import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

const fromHere = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))
const boundaries = fromHere('./boundaries.tsx')
const exact = (name: string) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)

// The real AuthProvider, App Connect session manager and session notices, on
// the /staging build's App Connect anchor and group (only the anchor as a member). Only chain reads, the SDK and the
// wallet's QR panel are replaced (boundaries.tsx); the key ring lives in memory.
export default defineConfig({
  root: fromHere('./'),
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: [
      ...[
        'next/navigation',
        '@/lib/services/evo-sdk-service',
        '@/lib/services/identity-service',
        '@/lib/services/dpns-service',
        '@/lib/services/key-exchange-service',
        '@/lib/services/identity-update-builder',
        '@/lib/app-connect/platform-port',
        './platform-port',
        '@/components/auth/app-connect-login-panel',
        './app-connect-login-panel',
      ].map((name) => ({ find: exact(name), replacement: boundaries })),
      { find: exact('@/lib/auth/platform-auth-adapters'), replacement: fromHere('./auth-adapters.ts') },
      { find: '@', replacement: fromHere('../../') },
    ],
    dedupe: ['react', 'react-dom'],
  },
  define: {
    'process.env': JSON.stringify({
      NODE_ENV: 'test',
      NEXT_PUBLIC_NETWORK: 'testnet',
      NEXT_PUBLIC_STORAGE_SCOPE: 'auth-component-test',
      NEXT_PUBLIC_LOGIN_PROTOCOL: 'app-connect',
      NEXT_PUBLIC_APP_CONNECT_APP_ID: '8mjmcXmfLyFAX6BkawQbiuWUaNXyN3T7cSKTdTXhpDVU',
      NEXT_PUBLIC_APP_CONNECT_GROUP_ID: 'DrNB3VwKSv2zz1E7beNKFVMzyavhD2Nn1L6Lhz3K9ivR',
      NEXT_PUBLIC_APP_CONNECT_GROUP_OWNER: '6dV6s3a6Qyr6n3fn1wWmjzc3FanqhnBV2V57469MiPog',
      NEXT_PUBLIC_APP_CONNECT_GROUP_MEMBERS: '8mjmcXmfLyFAX6BkawQbiuWUaNXyN3T7cSKTdTXhpDVU:1',
    }),
  },
  server: { host: '127.0.0.1', fs: { allow: [fromHere('../../')] } },
  optimizeDeps: { entries: ['index.html'] },
})
