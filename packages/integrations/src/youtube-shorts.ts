import type { CallOptions } from './twitch-app';

/**
 * Whether a video is a Short (plan 10.5, P19). YouTube's API does not say. Its site does: a Short
 * has a page of its own at `/shorts/<id>`, and any other video's address there leads on to
 * `/watch`. Only the headers of the answer are read.
 */
const YOUTUBE_SITE = 'https://www.youtube.com';

export interface ShortsPageSettings {
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

/**
 * True when the video's page as a Short opens, false when it leads to the usual one. Null when the
 * answer says neither: visitors from Europe may be led to a page about cookies first, and YouTube
 * may be out of reach or have had enough of us.
 */
export type ShortsPage = (videoId: string, options?: CallOptions) => Promise<boolean | null>;

export function shortsPage(settings: ShortsPageSettings = {}): ShortsPage {
  const fetcher = settings.fetch ?? globalThis.fetch;
  return async (videoId, { signal } = {}) => {
    signal?.throwIfAborted();
    const page = `${YOUTUBE_SITE}/shorts/${encodeURIComponent(videoId)}`;
    const timeout = AbortSignal.timeout(settings.timeoutMs ?? 5_000);
    let response: Response;
    try {
      response = await fetcher(page, {
        method: 'HEAD',
        redirect: 'manual',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      signal?.throwIfAborted();
      return null;
    }
    if (response.status === 200) return true;
    const next = response.headers.get('location');
    if (!next || !URL.canParse(next, page)) return null;
    const { hostname, pathname, searchParams } = new URL(next, page);
    const isUsual =
      (hostname === 'youtube.com' || hostname.endsWith('.youtube.com')) &&
      pathname === '/watch' &&
      searchParams.get('v') === videoId;
    return isUsual ? false : null;
  };
}
