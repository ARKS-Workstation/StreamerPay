import { requestLogger } from '../../lib/log';

export const dynamic = 'force-dynamic';

/** Liveness for the uptime check (plan 3.8). */
export function GET(request: Request): Response {
  requestLogger(request.headers).debug('healthz');
  return Response.json({ status: 'ok' }, { headers: { 'Cache-Control': 'no-store' } });
}
