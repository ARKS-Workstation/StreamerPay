import type { NextConfig } from 'next';

import { EMAIL_FONT_HEADERS, FRAME_HEADERS, STATIC_SECURITY_HEADERS } from './lib/security-headers';

/**
 * Pages and routes named `*.dev.tsx` or `*.dev.ts` (the `/dev/design` gallery, the layout and
 * email previews) exist only outside production builds; `pnpm --filter @sp/web check:routes`
 * proves a production build has none.
 */
const devPages = process.env.NODE_ENV !== 'production';

/** Game pictures come from the `assets` bucket (plan 3.1) through our own image address. */
const assets = process.env.ASSETS_ORIGIN;

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // The UI checks read our own status messages: no "Compiling…" badge among them.
  ...(process.env.E2E_NO_DEV_BADGE ? { devIndicators: false } : {}),
  // No AGENTS.md written into the repository by `next dev` or `next build`.
  agentRules: false,
  experimental: { agentUpgrade: false },
  pageExtensions: devPages ? ['tsx', 'ts', 'dev.tsx', 'dev.ts'] : ['tsx', 'ts'],
  poweredByHeader: false,
  images: {
    formats: ['image/avif', 'image/webp'],
    remotePatterns: assets && URL.canParse(assets) ? [new URL('/games/**', assets)] : [],
    // The UI checks' stand-in for the bucket is on this machine; the real one never is.
    dangerouslyAllowLocalIP: process.env.E2E_LOCAL_ASSETS === '1',
  },
  // Workspace packages ship TypeScript source.
  transpilePackages: [
    '@sp/config',
    '@sp/db',
    '@sp/domain',
    '@sp/emails',
    '@sp/integrations',
    '@sp/ledger',
    '@sp/ui',
  ],
  // pino, Sentry, pg-boss and postgres.js run on the server only, from node_modules.
  serverExternalPackages: ['pino', '@sentry/node', 'pg-boss', 'postgres'],
  headers: async () => [
    { source: '/:path*', headers: [...STATIC_SECURITY_HEADERS] },
    // Every path but the console's email previews, which our own console frames.
    { source: '/:path((?!console/preview/).*)', headers: [...FRAME_HEADERS] },
    // The fonts emails name (design 10.1): fetched by mail clients, from any origin.
    { source: '/email-fonts/:file', headers: [...EMAIL_FONT_HEADERS] },
  ],
};

export default nextConfig;
