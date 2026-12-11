import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import base from '../components/vite.config'

const alias = Array.isArray(base.resolve?.alias) ? base.resolve.alias : []
export default defineConfig({
  ...base,
  root: fileURLToPath(new URL('./', import.meta.url)),
  resolve: {
    ...base.resolve,
    alias: [
      { find: /^@\/lib\/feed\/resolve-quoted-posts$/, replacement: fileURLToPath(new URL('./quoted-post-mocks.ts', import.meta.url)) },
      ...alias,
    ],
  },
})
