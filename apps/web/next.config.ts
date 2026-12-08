import type { NextConfig } from 'next';

import { STATIC_SECURITY_HEADERS } from './lib/security-headers';

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // Workspace packages ship TypeScript source.
  transpilePackages: ['@sp/config', '@sp/db', '@sp/domain', '@sp/emails', '@sp/integrations'],
  // pino, Sentry and postgres.js run on the server only, from node_modules.
  serverExternalPackages: ['pino', '@sentry/node', 'postgres'],
  headers: async () => [{ source: '/:path*', headers: [...STATIC_SECURITY_HEADERS] }],
};

export default nextConfig;
