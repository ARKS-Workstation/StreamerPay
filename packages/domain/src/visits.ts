/**
 * What a request to a page tells the visit log (plan 9.3, 10.6): whether a person opened it, and
 * with which kind of browser. The user agent itself is read here and never kept.
 */

/** The browsers a visit tells apart, as `visits.browser_family` holds them. */
export const BROWSER_FAMILIES = [
  'chrome',
  'safari',
  'firefox',
  'edge',
  'opera',
  'samsung_internet',
  'other',
] as const;

export type BrowserFamily = (typeof BROWSER_FAMILIES)[number];

/** In this order: nearly every browser also names Chrome or Safari, for old sites' sake. */
const FAMILY: readonly [BrowserFamily, RegExp][] = [
  ['edge', /\bEdg(?:e|A|iOS)?\//],
  ['opera', /\b(?:OPR|OPT|OPiOS|Opera)\//],
  ['samsung_internet', /\bSamsungBrowser\//],
  ['firefox', /\b(?:Firefox|FxiOS)\//],
  ['chrome', /\b(?:Chrome|Chromium|CriOS)\//],
  // Every browser inside another app on Apple's systems is Safari's engine under no name.
  ['safari', /\bSafari\/|\((?:iPhone|iPad|iPod|Macintosh)\b.*AppleWebKit\//],
];

/** Longer than any browser's: a header is anyone's to fill, and every pattern reads all of it. */
const read = (userAgent: string | null | undefined) => (userAgent ?? '').slice(0, 1024);

/** The family of the browser that sent this user agent. */
export function browserFamily(userAgent: string | null | undefined): BrowserFamily {
  const said = read(userAgent);
  return FAMILY.find(([, pattern]) => pattern.test(said))?.[0] ?? 'other';
}

/**
 * Programs that fetch a page nobody is looking at: the link previews of chat apps and social
 * networks, search engines, monitors. Most say "bot" or give an address to complain to. Google's
 * go by names such as "Google-Youtube-Links", which follows the links under a video. No browser of
 * the last ten years calls itself "compatible". Browsers inside apps are people, and so are the
 * phones of a maker called Cubot.
 */
const PROGRAM =
  /^mozilla\/5\.0 \(compatible;|\bgoogle-|\bgoogleother\b|mediapartners|(?<!cu)bot|crawl|spider|preview|external(?:hit|agent|fetcher)|whatsapp\/|\+https?:|http.?client|headless|lighthouse|embedly|iframely|mastodon/i;

/** Whether a program rather than a person sent this user agent; none at all is a program's. */
export function isProgram(userAgent: string | null | undefined): boolean {
  const said = read(userAgent);
  return !said || PROGRAM.test(said);
}

/** The part of `Headers` these read, so that anything with a `get` will do. */
interface RequestHeaders {
  get(name: string): string | null;
}

/** Whether a browser is only getting the page ready, before anyone asked to see it. */
export function isPrefetch(headers: RequestHeaders): boolean {
  return ['sec-purpose', 'purpose', 'x-moz'].some((name) =>
    (headers.get(name) ?? '').toLowerCase().includes('prefetch'),
  );
}

/** Whether a browser is showing a page again: the reload button, or a page it was told to check. */
export function isReload(headers: RequestHeaders): boolean {
  return /\b(?:max-age=0|no-cache)\b/i.test(headers.get('cache-control') ?? '');
}

/**
 * Whether one of our own pages led here: a step within a visit, not another one. Safari before
 * 16.4 does not say, and then each page counts.
 */
export function isOwnStep(headers: RequestHeaders): boolean {
  return headers.get('sec-fetch-site') === 'same-origin';
}
