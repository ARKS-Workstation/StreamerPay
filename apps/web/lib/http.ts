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

export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

/**
 * Reads a JSON request body of at most `maxBytes`, refusing anything else: another content type
 * (415), a larger body, whether declared or streamed (413), or invalid UTF-8 or JSON (400).
 */
export async function readJsonBody(request: Request, maxBytes: number): Promise<JsonBody> {
  const type = request.headers.get('content-type') ?? '';
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    return {
      ok: false,
      response: errorResponse(request, 415, 'unsupported_media_type', 'Send JSON.'),
    };
  }
  const tooLarge = (): JsonBody => ({
    ok: false,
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
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { ok: true, value: JSON.parse(text) as unknown };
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
