import type { NextConfig } from 'next';

import { STATIC_SECURITY_HEADERS } from './lib/security-headers';

/**
 * Pages named `page.dev.tsx` (the `/dev/design` gallery) exist only outside production builds;
 * `pnpm --filter @sp/web check:routes` proves a production build has none.
 */
const devPages = process.env.NODE_ENV !== 'production';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // No AGENTS.md written into the repository by `next dev` or `next build`.
  agentRules: false,
  experimental: { agentUpgrade: false },
  pageExtensions: devPages ? ['tsx', 'ts', 'dev.tsx'] : ['tsx', 'ts'],
  poweredByHeader: false,
  // Workspace packages ship TypeScript source.
  transpilePackages: [
    '@sp/config',
    '@sp/db',
    '@sp/domain',
    '@sp/emails',
    '@sp/integrations',
    '@sp/ui',
  ],
  // pino, Sentry and postgres.js run on the server only, from node_modules.
  serverExternalPackages: ['pino', '@sentry/node', 'postgres'],
  headers: async () => [{ source: '/:path*', headers: [...STATIC_SECURITY_HEADERS] }],
};

export default nextConfig;
