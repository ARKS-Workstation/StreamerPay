import { databaseCaCert, loadEnvironment } from '@sp/config';
import { z } from 'zod';

import { migrate } from '../migrate';

/**
 * `pnpm db:migrate`: applies pending migrations to DATABASE_URL. With DATABASE_CA_CERT (the managed
 * cluster's CA certificate), the server is verified against it.
 */
const env = loadEnvironment(
  z.object({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    DATABASE_CA_CERT: databaseCaCert,
  }),
);

const result = await migrate(
  env.DATABASE_URL,
  undefined,
  env.DATABASE_CA_CERT ? { ca: env.DATABASE_CA_CERT } : {},
);
console.info(
  result.applied.length === 0
    ? `Database is up to date (${result.alreadyApplied.length} migrations already applied).`
    : `Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`,
);
