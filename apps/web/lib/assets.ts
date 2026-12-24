import { assetsEnvironmentSchema, loadEnvironment } from '@sp/config';

let origin: string | null | undefined;

/** Where the public `assets` bucket is reached (plan 3.1), or null while there is none. */
export function assetsOrigin(): string | null {
  if (origin === undefined) origin = loadEnvironment(assetsEnvironmentSchema).ASSETS_ORIGIN ?? null;
  return origin;
}

/**
 * The address of a file in the `assets` bucket (`games/horror/key-art.jpg`), or null while there
 * is no bucket: whatever shows it then draws its placeholder.
 */
export function assetUrl(file: string): string | null {
  const base = assetsOrigin();
  return base ? `${base}/${file}` : null;
}

const MOST_BYTES = 6 * 1024 * 1024;

/**
 * A picture in the bucket as a `data:` address, for a drawing that has to hold it (`next/og`), or
 * null when there is none, it is not a JPEG or PNG, or the bucket does not answer in time: the
 * drawing then goes without it.
 */
export async function assetData(
  file: string,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  const url = assetUrl(file);
  if (!url) return null;
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(3000) });
    const type = response.headers.get('content-type')?.split(';')[0]?.trim() ?? '';
    if (!response.ok || (type !== 'image/jpeg' && type !== 'image/png')) return null;
    const body = Buffer.from(await response.arrayBuffer());
    return body.length <= MOST_BYTES ? `data:${type};base64,${body.toString('base64')}` : null;
  } catch {
    return null;
  }
}
