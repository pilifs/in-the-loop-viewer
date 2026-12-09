import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/**/test/**/*.test.ts', 'apps/**/test/**/*.test.ts', 'tools/**/test/**/*.test.ts', 'collector/**/test/**/*.test.ts'],
    environment: 'node',
    alias: {
      // Site modules read bindings from cloudflare:workers; tests stub it.
      'cloudflare:workers': new URL('./tools/test/cloudflare-workers-stub.ts', import.meta.url).pathname,
    },
  },
});
