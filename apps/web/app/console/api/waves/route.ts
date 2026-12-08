import { waveRoutes } from '../../../../lib/waves';

/** Schedules a wave of leads, with a reason; founders only, audited (plan 11.2, P21). */
export async function POST(request: Request): Promise<Response> {
  return waveRoutes().schedule(request);
}
