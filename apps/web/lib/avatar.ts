/**
 * Serves a channel's picture, or a video's, from our own address (design 5.6): the visitor's
 * browser never calls the platform, and the page's image policy stays 'self'. `url` has passed
 * `channelAvatarUrl` or comes from `videoPictureUrl`, so it is one of the platforms' picture hosts;
 * redirects are refused, so it stays one.
 */
const MAX_BYTES = 512 * 1024;
const TYPES = /^image\/(?:png|jpeg|webp|gif|avif)$/;

/** A few recent pictures, so a busy page does not ask the platform for each visitor. */
const CACHE_MS = 60 * 60 * 1000;
const CACHE_BYTES = 16 * 1024 * 1024;
interface Picture {
  bytes: Uint8Array<ArrayBuffer>;
  type: string;
  until: number;
}
const cache = new Map<string, Picture>();
let cached = 0;

function forget(url: string) {
  const old = cache.get(url);
  if (!old) return;
  cached -= old.bytes.byteLength;
  cache.delete(url);
}

function keep(url: string, picture: Picture) {
  forget(url);
  cache.set(url, picture);
  cached += picture.bytes.byteLength;
  // Oldest first: a Map keeps insertion order.
  for (const oldest of cache.keys()) {
    if (cached <= CACHE_BYTES) break;
    forget(oldest);
  }
}

async function download(url: string, fetcher: typeof globalThis.fetch): Promise<Picture | null> {
  const response = await fetcher(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: { Accept: 'image/*' },
  });
  const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase();
  if (!response.ok || !type || !TYPES.test(type) || !response.body) {
    await response.body?.cancel();
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return { bytes, type, until: Date.now() + CACHE_MS };
}

const none = () =>
  new Response(null, { status: 404, headers: { 'Cache-Control': 'public, max-age=300' } });

/** The picture at `url`, from memory or its platform; null when it cannot be had. */
async function pictureAt(url: string, fetcher: typeof globalThis.fetch): Promise<Picture | null> {
  const kept = cache.get(url);
  if (kept && kept.until > Date.now()) return kept;
  const picture = await download(url, fetcher).catch(() => null);
  if (picture) keep(url, picture);
  return picture;
}

/** The picture, or a 404, on which the avatar shows the name's first letter instead. */
export async function avatarResponse(
  url: string | null,
  cacheControl = 'public, max-age=3600',
  fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<Response> {
  const picture = url && (await pictureAt(url, fetcher));
  if (!picture) return none();
  return new Response(picture.bytes, {
    headers: {
      'Content-Type': picture.type,
      'Content-Length': String(picture.bytes.byteLength),
      'Cache-Control': cacheControl,
      // A picture is only ever a picture, whatever bytes it holds.
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    },
  });
}

/**
 * The picture as a `data:` address, for a drawing that has to hold it (`next/og`), which knows
 * only JPEG and PNG: null for any other kind. `loaded` is false when the platform did not send
 * one, so that a drawing without it is not kept.
 */
export async function avatarData(
  url: string | null,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
): Promise<{ data: string | null; loaded: boolean }> {
  if (!url) return { data: null, loaded: true };
  const picture = await pictureAt(url, fetcher);
  if (!picture) return { data: null, loaded: false };
  const drawn = picture.type === 'image/jpeg' || picture.type === 'image/png';
  const base64 = Buffer.from(picture.bytes).toString('base64');
  return { data: drawn ? `data:${picture.type};base64,${base64}` : null, loaded: true };
}
