import { cloudflareTest } from '@cloudflare/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { setupFiles: ['./test/setup.ts'] },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: './wrangler.jsonc' },
      miniflare: {
        bindings: {
          SITE_HOST: 'acme.example.org',
          MASTHEAD_HOST: 'masthead.acme.example.org',
          BOOTSTRAP_SECRET: 'test-bootstrap-secret',
        },
      },
    }),
  ],
})
