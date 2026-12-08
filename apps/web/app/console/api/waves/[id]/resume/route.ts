import { waveRoutes } from '../../../../../../lib/waves';

/** Resumes a paused wave, with a reason; founders only, audited (plan 11.2). */
export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await context.params;
  return waveRoutes().resume(request, id);
}
