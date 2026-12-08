import { workerHeartbeatAge } from '@sp/db';

import { webSql } from '../../../lib/db';
import { workerHealthHandler } from '../../../lib/health';

export const dynamic = 'force-dynamic';

/** The worker's heartbeat for the uptime check (plan 3.8, docs/infra.md). */
export const GET = workerHealthHandler(() => workerHeartbeatAge(webSql()));
