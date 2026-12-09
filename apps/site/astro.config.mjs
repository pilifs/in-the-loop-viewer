// @ts-check
import { defineConfig } from 'astro/config';
import cloudflare from '@astrojs/cloudflare';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Hashed CSS, JS and fonts are served from the static host in deployed environments
// (STRATEGY.md §4.3): the site Worker serves no static assets.
const STATIC_ORIGIN = process.env.STATIC_ORIGIN || undefined;
const ingestConfig = fileURLToPath(new URL('../ingest/wrangler.jsonc', import.meta.url));
const withIngest = process.env.LOOP_DEV_INGEST !== '0' && existsSync(ingestConfig);

export default defineConfig({
  output: 'server',
  // Public pages carry no cookies and nothing per user: no sessions, and no image transforms.
  session: false,
  adapter: cloudflare({
    imageService: 'passthrough',
    configPath: './wrangler.jsonc',
    // Local development runs the ingest Worker beside the site, sharing one persisted state, so the
    // site reads what ingest projected and binds to its FactoryLive Durable Object.
    auxiliaryWorkers: withIngest ? [{ configPath: ingestConfig }] : [],
    persistState: { path: fileURLToPath(new URL('../../.wrangler/state', import.meta.url)) },
  }),
  build: {
    assetsPrefix: STATIC_ORIGIN,
    inlineStylesheets: 'never',
  },
  compressHTML: true,
  prefetch: false,
  devToolbar: { enabled: false },
  trailingSlash: 'never',
  security: {
    checkOrigin: true,
    // A strict CSP: Astro hashes every inline script and style it emits; external ones come from this
    // origin or the static host. Inline style attributes (bar widths) are allowed by style-src-attr.
    csp: {
      algorithm: 'SHA-256',
      directives: [
        "default-src 'self'",
        `img-src 'self' data:${STATIC_ORIGIN ? ` ${STATIC_ORIGIN}` : ''}`,
        `font-src 'self'${STATIC_ORIGIN ? ` ${STATIC_ORIGIN}` : ''}`,
        "connect-src 'self'",
        "object-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
      ],
      scriptDirective: { resources: ["'self'", ...(STATIC_ORIGIN ? [STATIC_ORIGIN] : [])] },
      styleDirective: {
        resources: ["'self'", ...(STATIC_ORIGIN ? [STATIC_ORIGIN] : []), { resource: "'unsafe-inline'", kind: 'attribute' }],
      },
    },
  },
  vite: {
    resolve: {
      alias: {
        '@client': fileURLToPath(new URL('../../packages/client/src', import.meta.url)),
      },
    },
  },
});
