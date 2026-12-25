import { REQUEST_ID_HEADER } from '@sp/domain';

/** The one error shape every response uses, as in the api (plan 3.3). */
export function errorResponse(
  request: Request,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): Response {
  return Response.json(
    { error: { code, message, requestId: request.headers.get(REQUEST_ID_HEADER) ?? '' } },
    { status, headers: { 'Cache-Control': 'no-store', ...headers } },
  );
}

/** Sends the browser on to a page of ours after a post. */
export const goTo = (path: string): Response =>
  new Response(null, { status: 303, headers: { Location: path, 'Cache-Control': 'no-store' } });

/** Whether a page's own script sent a form, rather than the browser by itself. */
export const byScript = (request: Request): boolean =>
  (request.headers.get('accept') ?? '').includes('application/json');

export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

/**
 * Reads a request body of at most `maxBytes`, refusing another content type (415) or a larger
 * body, whether declared or streamed (413). Next hands a route at most 10 MiB of a body and drops
 * the rest without a word, so `maxBytes` stays under that.
 */
export async function readBytes(
  request: Request,
  maxBytes: number,
  type: RegExp,
  expected: string,
): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; response: Response }> {
  if (!type.test(request.headers.get('content-type') ?? '')) {
    return {
      ok: false,
      response: errorResponse(request, 415, 'unsupported_media_type', `Send ${expected}.`),
    };
  }
  const tooLarge = () => ({
    ok: false as const,
    response: errorResponse(request, 413, 'payload_too_large', 'The request is too large.'),
  });
  const declared = Number(request.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) return tooLarge();

  const chunks: Uint8Array[] = [];
  let size = 0;
  if (request.body) {
    const reader = request.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        return tooLarge();
      }
      chunks.push(value);
    }
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

/** Reads a request body as UTF-8 text, with the refusals of `readBytes` and, for others, a 400. */
async function readLimitedText(
  request: Request,
  maxBytes: number,
  type: RegExp,
  expected: string,
): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const body = await readBytes(request, maxBytes, type, expected);
  if (!body.ok) return body;
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(body.bytes) };
  } catch {
    return {
      ok: false,
      response: errorResponse(request, 400, 'invalid_request', 'The request is not valid text.'),
    };
  }
}

/**
 * Reads a JSON request body of at most `maxBytes`, refusing anything else: another content type
 * (415), a larger body, whether declared or streamed (413), or invalid UTF-8 or JSON (400).
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBody> {
  const body = await readLimitedText(request, maxBytes, /^application\/json\s*(;|$)/i, 'JSON');
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.text) as unknown };
  } catch {
    return {
      ok: false,
      response: errorResponse(
        request,
        400,
        'invalid_request',
        'The request body is not valid JSON.',
      ),
    };
  }
}

/** Reads an HTML form post (urlencoded) of at most `maxBytes`, with the same refusals. */
export async function readFormBody(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: URLSearchParams } | { ok: false; response: Response }> {
  const body = await readLimitedText(
    request,
    maxBytes,
    /^application\/x-www-form-urlencoded\s*(;|$)/i,
    'a form',
  );
  return body.ok ? { ok: true, value: new URLSearchParams(body.text) } : body;
}
