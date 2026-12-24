/**
 * Pages that send a visitor on without a redirect: `<meta http-equiv="refresh">`, as t.co answers
 * a browser, or a `Refresh` header. For the link check (plan 10.2). The text is a stranger's, so no
 * pattern here can match a piece of it in two ways: the time taken grows with its length alone.
 */

/** A longer wait is a page to read that happens to move on, not a way through. */
const MAX_WAIT_SECONDS = 10;

/** Where a refresh leads, from a `Refresh` header or a tag's `content`; null when nowhere else. */
export function refreshTarget(content: string): string | null {
  const parts = /^\s*(?=[\d.])(\d*)(?:\.[\d.]*)?\s*[;,\s](.*)$/s.exec(content);
  if (!parts || Number(parts[1]) > MAX_WAIT_SECONDS) return null;
  const target = (parts[2] ?? '').trim().replace(/^url\s*=\s*/i, '');
  const quote = target.charAt(0);
  const url = quote === '"' || quote === "'" ? target.slice(1).split(quote, 1)[0] : target;
  return url?.trim() || null;
}

const NAMED: Readonly<Record<string, string>> = {
  amp: '&',
  quot: '"',
  apos: "'",
  lt: '<',
  gt: '>',
};

/** An attribute's value as a browser reads it, for the character references that links have. */
const decoded = (value: string): string =>
  value.replace(
    /&(?:#(\d{1,7})|#x([\da-f]{1,6})|(amp|quot|apos|lt|gt));/gi,
    (_whole, decimal?: string, hex?: string, name?: string) => {
      if (name) return NAMED[name.toLowerCase()] ?? '';
      const point = decimal ? Number(decimal) : Number.parseInt(hex ?? '', 16);
      return point > 0x10ffff ? '\u{FFFD}' : String.fromCodePoint(point);
    },
  );

/** The attributes of the tag whose name ends at `start`, and where they do. */
function readAttributes(page: string, start: number): { of: Map<string, string>; end: number } {
  const attribute = /[\s/]*([^\s/>=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>][^\s>]*)))?/y;
  attribute.lastIndex = start;
  const of = new Map<string, string>();
  let end = start;
  for (let one = attribute.exec(page); one; one = attribute.exec(page)) {
    end = attribute.lastIndex;
    const [, name = '', double, single, bare] = one;
    // Of two with the same name, the first counts.
    if (!of.has(name.toLowerCase())) of.set(name.toLowerCase(), double ?? single ?? bare ?? '');
  }
  return { of, end };
}

/** Where the page's own refresh leads, from as much of its HTML as there is; null without one. */
export function pageRefresh(html: string): string | null {
  const page = html.replace(/<!--.*?(?:-->|$)/gs, '');
  const meta = /<meta(?=[\s/])/gi;
  while (meta.exec(page)) {
    const { of, end } = readAttributes(page, meta.lastIndex);
    if (of.get('http-equiv')?.trim().toLowerCase() === 'refresh') {
      const target = refreshTarget(decoded(of.get('content') ?? ''));
      if (target) return target;
    }
    const close = page.indexOf('>', end);
    // A tag that never closes has the rest of the page inside it.
    if (close === -1) return null;
    meta.lastIndex = close;
  }
  return null;
}
