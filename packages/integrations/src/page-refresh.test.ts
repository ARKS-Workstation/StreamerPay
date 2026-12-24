import { describe, expect, it } from 'vitest';

import { pageRefresh, refreshTarget } from './page-refresh';

describe('where a refresh leads (plan 10.2)', () => {
  it.each([
    ['0;url=https://a.example/x', 'https://a.example/x'],
    ['0; URL=https://a.example/x', 'https://a.example/x'],
    ['5 , url = https://a.example/x ', 'https://a.example/x'],
    ['0 https://a.example/x', 'https://a.example/x'],
    ['0;/games/horror?code=MAYA', '/games/horror?code=MAYA'],
    [`0;url='https://a.example/x' and more`, 'https://a.example/x'],
    ['0;url="https://a.example/x', 'https://a.example/x'],
    ['  1.5;url=/x', '/x'],
    ['.5;url=/x', '/x'],
    ['10;url=/x', '/x'],
  ])('%s', (content, target) => {
    expect(refreshTarget(content)).toBe(target);
  });

  it.each([
    // Only the page itself, again and again.
    '0',
    '30',
    '0;',
    '0; url=',
    `0;url=''`,
    '0   ',
    // Too long to wait for, and not a time at all.
    '11;url=/x',
    '99999999999999999999999;url=/x',
    '',
    'url=/x',
    ';url=/x',
    '-1;url=/x',
    'soon;url=/x',
  ])('nowhere: %s', (content) => {
    expect(refreshTarget(content)).toBeNull();
  });
});

describe('a page that sends its visitor on (plan 10.2)', () => {
  const meta = (content: string) => `<meta http-equiv="refresh" content="${content}">`;

  it('is read as shorteners write it', () => {
    const shortener =
      '<head><noscript><META http-equiv="refresh" content="0;URL=https://a.example/x"></noscript>' +
      '<title>https://a.example/x</title></head><script>location.replace("…")</script>';
    expect(pageRefresh(shortener)).toBe('https://a.example/x');
  });

  it.each([
    [`<meta charset=utf-8>${meta('0;url=/x')}`, '/x'],
    [`<meta content='0;url=/x' HTTP-EQUIV=Refresh />`, '/x'],
    [`<META\n  data-x\n  http-equiv = " refresh "\n  content = 0;url=/x>`, '/x'],
    [`<meta/http-equiv="refresh"/content="0;url=/x"/>`, '/x'],
    [meta('0;url=/x?a=1&amp;b=2&#38;c=3&#x26;d=&quot;'), '/x?a=1&b=2&c=3&d="'],
    [meta('0;url=/x?&#9999999;&nope;'), '/x?\u{FFFD}&nope;'],
    // A quoted ">" does not end the tag, and of two attributes the first counts.
    [`<meta name="a > b" http-equiv="refresh" content="0;url=/x" content="0;url=/y">`, '/x'],
    // The first refresh that leads anywhere.
    [`${meta('30')}${meta('0;url=/x')}${meta('0;url=/y')}`, '/x'],
    [`<!-- ${meta('0;url=/no')} -->${meta('0;url=/x')}`, '/x'],
    [`${meta('0;url=/x')}<!-- never closed`, '/x'],
  ])('%s', (html, target) => {
    expect(pageRefresh(html)).toBe(target);
  });

  it.each([
    '',
    '<title>Merch</title><p>Use code MAYA</p>',
    `<!-- ${meta('0;url=/x')} -->`,
    `<!-- never closed ${meta('0;url=/x')}`,
    `<metal http-equiv="refresh" content="0;url=/x">`,
    `<meta name="refresh" content="0;url=/x">`,
    `<meta http-equiv="refresh">`,
    // Without quotes, a value runs on until a space.
    `<meta http-equiv=refresh/content="0;url=/x">`,
    `<meta http-equiv="refresh" content="60;url=/x">`,
    `&lt;meta http-equiv="refresh" content="0;url=/x"&gt;`,
  ])('that does not: %s', (html) => {
    expect(pageRefresh(html)).toBeNull();
  });

  it('is read in a blink however it is built', () => {
    const n = 100_000;
    const hostile = [
      '<meta '.repeat(n / 6),
      '<meta a="'.repeat(n / 9),
      `<meta a=">`.repeat(n / 10),
      `<meta a='`.repeat(n / 9) + '"',
      '<meta =>'.repeat(n / 8),
      `<meta${' '.repeat(n)}`,
      `<meta a${' '.repeat(n)}b`,
      `<meta ${'a '.repeat(n / 2)}>`,
      `<meta a=${' '.repeat(n)}"`,
      '<!--'.repeat(n / 4),
      '<!---'.repeat(n / 5),
      meta('9'.repeat(n)),
      meta('1.'.repeat(n / 2)),
      meta(`0${' '.repeat(n)}`),
      meta(`0;url${' '.repeat(n)}`),
      meta(`0;url=${'&#38'.repeat(n / 4)}`),
      meta(`0;url=${'&amp'.repeat(n / 4)}`),
      ' '.repeat(n) + meta(' '.repeat(n)),
    ];
    for (const html of hostile) {
      // Processor time: a busy machine makes everything take long by the clock.
      const before = process.cpuUsage();
      pageRefresh(html);
      refreshTarget(html);
      const { user, system } = process.cpuUsage(before);
      expect((user + system) / 1000, html.slice(0, 30)).toBeLessThan(150);
    }
  });
});
