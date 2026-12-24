/**
 * Channel and video pictures (design 5.6). The platforms keep them; we show them through our own
 * address, so a visitor's browser never calls the platform, and fetch them only from the
 * platforms' own picture hosts, whatever an API answer says.
 */
const PICTURE_HOSTS: ReadonlySet<string> = new Set([
  // YouTube
  'yt3.ggpht.com',
  'yt3.googleusercontent.com',
  // Twitch
  'static-cdn.jtvnw.net',
]);

/**
 * A channel picture's address when it is one of the platforms' own, over https; null otherwise.
 * `standIns` are the origins of the UI checks' local platforms, never set in production.
 */
export function channelAvatarUrl(
  raw: string | null | undefined,
  standIns: readonly string[] = [],
): string | null {
  if (!raw || raw.length > 2048) return null;
  let url: URL;
  try {
    // YouTube has answered with addresses that begin with `//`.
    url = new URL(raw.startsWith('//') ? `https:${raw}` : raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (standIns.includes(url.origin)) return url.href;
  if (url.protocol !== 'https:' || url.port !== '') return null;
  return PICTURE_HOSTS.has(url.hostname) ? url.href : null;
}

const VIDEO_PICTURES = 'https://i.ytimg.com';

/**
 * The picture YouTube shows a video with: the largest one that every video has. It is 480 by 360,
 * with the video's own shape inside black bars. `standIn` is the UI checks' local YouTube.
 */
export const videoPictureUrl = (videoId: string, standIn?: string): string =>
  `${standIn ?? VIDEO_PICTURES}/vi/${encodeURIComponent(videoId)}/hqdefault.jpg`;
