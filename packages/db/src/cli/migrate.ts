import { loadEnvironment } from '@sp/config';
import { z } from 'zod';

import { migrate } from '../migrate.js';

const env = loadEnvironment(
  z.object({
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  }),
);

const result = await migrate(env.DATABASE_URL);
console.info(
  result.applied.length === 0
    ? `Database is up to date (${result.alreadyApplied.length} migrations already applied).`
    : `Applied ${result.applied.length} migration(s): ${result.applied.join(', ')}`,
);
