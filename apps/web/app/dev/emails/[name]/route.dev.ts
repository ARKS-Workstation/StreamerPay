import { emailSamples, renderEmail } from '@sp/emails';

/**
 * One sample email as its own page (development only; design 10, UI checks): the HTML part, or
 * the plain-text part with `?text`. Fonts and links point at this server.
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ name: string }> },
): Promise<Response> {
  const { name } = await params;
  const url = new URL(request.url);
  const sample = emailSamples(url.origin).find((s) => s.name === name);
  if (!sample) return new Response('No such sample.', { status: 404 });
  const { html, text } = await renderEmail(sample.element);
  return url.searchParams.has('text')
    ? new Response(text, { headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    : new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
