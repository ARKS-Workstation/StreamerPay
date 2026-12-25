/**
 * Money and dates for display (design 4.3), the one place they are formatted.
 *
 * Money is always US dollars from integer cents, never a float: `$1,204.50`. A negative amount
 * shows a true minus sign (U+2212) in the UI and an ASCII hyphen in plain text and chat. A delta
 * always carries its sign (`+$7.62`), except zero.
 *
 * Dates show the month as a word, in the reader's locale and time zone, without the year when it
 * is the current one there.
 */

const MINUS = '−';
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export interface MoneyOptions {
  /** Plain text and chat: an ASCII hyphen for minus, as some bots mangle typographic marks. */
  plain?: boolean;
  /** A change, shown with its sign: `+$7.62` or `−$4.20` (zero has none). */
  delta?: boolean;
}

/** Formats integer cents as US dollars, exactly: the amount never passes through a float. */
export function formatMoney(cents: bigint, options: MoneyOptions = {}): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const decimal = `${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
  const amount = usd.format(decimal as Intl.StringNumericLiteral);
  if (negative) return `${options.plain ? '-' : MINUS}${amount}`;
  if (options.delta && abs > 0n) return `+${amount}`;
  return amount;
}

/** Where and how a reader reads dates: a BCP 47 locale and an IANA time zone. */
export interface DateContext {
  locale: string;
  timeZone: string;
  /** The current time, for dropping this year's year; tests move it. */
  now?: Date;
}

const yearIn = (date: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-US', { year: 'numeric', timeZone }).format(date);

/** `12 Jan 2027` (en-GB) or `Jan 12, 2027` (en-US); the year only when not the current one. */
export function formatDate(date: Date, context: DateContext): string {
  const thisYear =
    yearIn(date, context.timeZone) === yearIn(context.now ?? new Date(), context.timeZone);
  return new Intl.DateTimeFormat(context.locale, {
    day: 'numeric',
    month: 'short',
    ...(thisYear ? {} : { year: 'numeric' }),
    timeZone: context.timeZone,
  }).format(date);
}

/** The time of day in the reader's zone: `17:05` (en-GB) or `5:05 PM` (en-US). */
export function formatTime(date: Date, context: DateContext): string {
  return new Intl.DateTimeFormat(context.locale, {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: context.timeZone,
  }).format(date);
}

/** The size of a download, as systems count it: `5.4 GB`, `820 MB`, never less than `1 MB`. */
export function formatSize(bytes: number): string {
  const megabytes = Math.max(1, Math.round(bytes / 1_000_000));
  return megabytes < 1000 ? `${megabytes} MB` : `${(bytes / 1_000_000_000).toFixed(1)} GB`;
}

/** An activation user code in two groups of four: `WDJB-MJHT` (design 4.3, plan 8.2). */
export function formatUserCode(code: string): string {
  const compact = code.replace(/[^A-Za-z]/g, '').toUpperCase();
  return compact.length === 8 ? `${compact.slice(0, 4)}-${compact.slice(4)}` : compact;
}

export const DEFAULT_LOCALE = 'en-US';
export const DEFAULT_TIME_ZONE = 'UTC';
/** The cookie a signed-in reader's browser writes its IANA time zone to (design 4.3). */
export const TIME_ZONE_COOKIE = 'tz';

/** The first language of an `Accept-Language` header, if the runtime can format it; else en-US. */
export function localeFromAcceptLanguage(header: string | null | undefined): string {
  const first = (header ?? '').split(',')[0]?.split(';')[0]?.trim() ?? '';
  if (first === '' || first === '*' || first.length > 35) return DEFAULT_LOCALE;
  try {
    const [canonical] = Intl.getCanonicalLocales(first);
    if (canonical && Intl.DateTimeFormat.supportedLocalesOf([canonical]).length > 0) {
      return canonical;
    }
  } catch {
    // Not a language tag.
  }
  return DEFAULT_LOCALE;
}

/** The time zone a `tz` cookie names, if it is a real IANA zone; else null. */
export function knownTimeZone(value: string | null | undefined): string | null {
  if (!value || value.length > 64 || !/^[A-Za-z0-9_+/-]+$/.test(value)) return null;
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** The same to show dates in, which need some zone: UTC when the cookie names none. */
export const timeZoneFromCookie = (value: string | null | undefined): string =>
  knownTimeZone(value) ?? DEFAULT_TIME_ZONE;
