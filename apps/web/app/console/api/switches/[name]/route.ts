import { consoleRoutes } from '../../../../../lib/console';

/** Turns a kill switch on or off, with a reason; owners only, audited (plan 3.8). */
export async function POST(
  request: Request,
  context: { params: Promise<{ name: string }> },
): Promise<Response> {
  const { name } = await context.params;
  return consoleRoutes().setSwitch(request, name);
}
