import { describe, expect, it } from 'vitest';

import {
  BROWSER_FAMILIES,
  browserFamily,
  isOwnStep,
  isPrefetch,
  isProgram,
  isReload,
  type BrowserFamily,
} from './visits';

const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; SM-S938B)';
const KHTML = '(KHTML, like Gecko)';
const CHROMIUM = `AppleWebKit/537.36 ${KHTML} Chrome/143.0.0.0`;
const WEBKIT = `AppleWebKit/605.1.15 ${KHTML}`;

/** People's browsers, on their own and inside the apps where streamers' links are opened. */
const PEOPLE: readonly [BrowserFamily, string][] = [
  ['chrome', `${WINDOWS} ${CHROMIUM} Safari/537.36`],
  ['chrome', `${ANDROID} ${CHROMIUM} Mobile Safari/537.36`],
  ['chrome', `${IPHONE} ${WEBKIT} CriOS/143.0.7499.38 Mobile/15E148 Safari/604.1`],
  ['safari', `${MAC} ${WEBKIT} Version/18.1 Safari/605.1.15`],
  ['safari', `${IPHONE} ${WEBKIT} Version/18.1 Mobile/15E148 Safari/604.1`],
  ['firefox', `${WINDOWS.replace(')', '; rv:146.0)')} Gecko/20100101 Firefox/146.0`],
  ['firefox', `${IPHONE} ${WEBKIT} FxiOS/146.0 Mobile/15E148 Safari/605.1.15`],
  ['edge', `${WINDOWS} ${CHROMIUM} Safari/537.36 Edg/143.0.0.0`],
  ['edge', `${ANDROID} ${CHROMIUM} Mobile Safari/537.36 EdgA/143.0.0.0`],
  ['edge', `${IPHONE} ${WEBKIT} Version/18.0 EdgiOS/143.0.0.0 Mobile/15E148 Safari/605.1.15`],
  ['opera', `${WINDOWS} ${CHROMIUM} Safari/537.36 OPR/125.0.0.0`],
  ['samsung_internet', `${ANDROID} ${CHROMIUM} SamsungBrowser/29.0 Mobile Safari/537.36`],
  // Inside Android's and Apple's apps.
  ['chrome', `${ANDROID.replace(')', '; wv)')} Version/4.0 ${CHROMIUM} Mobile Safari/537.36`],
  ['safari', `${IPHONE} ${WEBKIT} Mobile/15E148 Instagram 390.0.0.0 (iPhone16,2; iOS 18_1)`],
  ['safari', `${IPHONE} ${WEBKIT} Mobile/15E148 [FBAN/FBIOS;FBAV/500.0.0.0]`],
  // Steam's own browser, and a phone by Cubot.
  [
    'chrome',
    `Mozilla/5.0 (Windows; U; Windows NT 10.0; en-US; Valve Steam Client/default/1765000000; ) ${CHROMIUM} Safari/537.36`,
  ],
  [
    'chrome',
    `Mozilla/5.0 (Linux; Android 14; CUBOT KINGKONG STAR) ${CHROMIUM} Mobile Safari/537.36`,
  ],
];

/** What fetches a link pasted in a chat or a post, and what reads the web for a search engine. */
const PROGRAMS = [
  'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)',
  'Twitterbot/1.0',
  'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
  'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
  'Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)',
  'TelegramBot (like TwitterBot)',
  'WhatsApp/2.24.20.89 A',
  'LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)',
  'Mozilla/5.0 (compatible; redditbot/1.0; +http://www.reddit.com/feedback)',
  // Apple's Messages.
  `${MAC} AppleWebKit/601.2.4 ${KHTML} Version/9.0.1 Safari/601.2.4 facebookexternalhit/1.1 Facebot Twitterbot/1.0`,
  `Mozilla/5.0 (Windows NT 6.1; WOW64) SkypeUriPreview Preview/0.5`,
  'Mozilla/5.0 (X11; Linux x86_64) Snap URL Preview Service; bot; snapchat; https://developers.snap.com/robots',
  'Valve/Steam HTTP Client 1.0 (550)',
  'http.rb/5.2.0 (Mastodon/4.3.1; +https://mastodon.example/)',
  `Mozilla/5.0 ${CHROMIUM.replace(KHTML, '(KHTML, like Gecko; compatible; Googlebot/2.1; +http://www.google.com/bot.html)')} Safari/537.36`,
  'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)',
  'Mozilla/5.0 (Linux; Android 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36 (compatible; Bytespider; spider-feedback@bytedance.com)',
  `${WINDOWS} AppleWebKit/537.36 ${KHTML} HeadlessChrome/143.0.0.0 Safari/537.36`,
  '',
];

describe('who opened a page (plan 9.3, 10.6)', () => {
  it('tells browser families apart, and people from programs', () => {
    for (const [family, userAgent] of PEOPLE) {
      expect(browserFamily(userAgent), userAgent).toBe(family);
      expect(isProgram(userAgent), userAgent).toBe(false);
    }
    for (const userAgent of PROGRAMS) expect(isProgram(userAgent), userAgent).toBe(true);
    // What follows the links under a video before anybody has seen it.
    for (const name of ['Google-Youtube-Links', 'Google-InspectionTool/1.0', 'GoogleOther']) {
      expect(isProgram(`Mozilla/5.0 (compatible; ${name})`), name).toBe(true);
      expect(isProgram(`${ANDROID} ${CHROMIUM} Mobile Safari/537.36 (${name})`), name).toBe(true);
    }
    expect(isProgram(null)).toBe(true);
    expect(browserFamily('Lynx/2.9.0')).toBe('other');
    expect(browserFamily(null)).toBe('other');
    // As the database checks them.
    for (const family of BROWSER_FAMILIES) expect(family).toMatch(/^[a-z_]{1,32}$/);
  });

  it('knows a page that a browser fetched ahead of time', () => {
    for (const [name, value] of [
      ['Sec-Purpose', 'prefetch'],
      ['Sec-Purpose', 'prefetch;prerender'],
      ['Purpose', 'prefetch'],
      ['X-Moz', 'prefetch'],
    ] as const) {
      expect(isPrefetch(new Headers({ [name]: value })), value).toBe(true);
    }
    expect(isPrefetch(new Headers())).toBe(false);
  });

  it('knows a reload from a page that is opened', () => {
    expect(isReload(new Headers({ 'Cache-Control': 'max-age=0' }))).toBe(true);
    expect(isReload(new Headers({ 'Cache-Control': 'no-cache' }))).toBe(true);
    expect(isReload(new Headers({ 'Cache-Control': 'max-age=3600' }))).toBe(false);
    expect(isReload(new Headers())).toBe(false);
  });

  it('knows a step from one of our own pages from a link followed anywhere else', () => {
    expect(isOwnStep(new Headers({ 'Sec-Fetch-Site': 'same-origin' }))).toBe(true);
    // Another subdomain is somewhere else, and so is an address that was typed.
    for (const from of ['cross-site', 'same-site', 'none']) {
      expect(isOwnStep(new Headers({ 'Sec-Fetch-Site': from })), from).toBe(false);
    }
    expect(isOwnStep(new Headers())).toBe(false);
  });

  it('reads a long user agent in no time, whatever is in it', () => {
    const started = performance.now();
    for (const part of ['(iPhone ', 'AppleWebKit', 'cubot ', 'external', '+http', 'Safari']) {
      browserFamily(part.repeat(20_000));
      isProgram(part.repeat(20_000));
    }
    // Read whole, these would take many seconds.
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
