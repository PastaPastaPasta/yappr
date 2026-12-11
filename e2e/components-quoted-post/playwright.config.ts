import { defineConfig } from '@playwright/test'
import base from '../components/playwright.config'

const port = Number(process.env.COMPONENT_TEST_PORT ?? 3197)
export default defineConfig({
  ...base,
  outputDir: '../../test-results/components-quoted-post',
  webServer: {
    ...base.webServer,
    url: `http://127.0.0.1:${port}/quoted-post.html`,
    command: `npx vite --config e2e/components-quoted-post/vite.config.ts --port ${port} --strictPort`,
  },
})
