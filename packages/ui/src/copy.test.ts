import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { BANNED_PHRASES, copyProblems, sentences } from './copy';
import { collectCopy, stringsInSource } from './copy-sources';

const root = join(import.meta.dirname, '..', '..', '..');
const design = readFileSync(join(root, 'docs', 'design.md'), 'utf8');

/** The text of a design section, from its heading to the next one. */
const section = (heading: string) => {
  const start = design.indexOf(heading);
  if (start < 0) throw new Error(`no section ${heading}`);
  return design.slice(start, design.indexOf('\n#', start + heading.length));
};

/** A table's last column, without markdown emphasis. */
const lastColumn = (text: string) =>
  [...text.matchAll(/^\|(.+)\|$/gm)]
    .map((row) => (row[1] ?? '').split('|').at(-1)?.trim() ?? '')
    .filter((cell) => cell !== '' && !/^-+$/.test(cell) && cell !== 'Copy')
    .map((cell) => cell.replaceAll('**', '').replaceAll('`', ''));

describe('the copy guardrail (design 9.4, 12.7)', () => {
  it('catches the pitch said wrong', () => {
    expect(copyProblems('Earn 30% of the price of every copy.')).toEqual([
      'says "30% of the price"',
    ]);
    expect(copyProblems('Your 5% of their sales.')).toEqual([
      'gives a share of sales without "after sales tax and card fees": "Your 5% of their sales."',
    ]);
    // The rule is per sentence: a qualifier in the next sentence does not count.
    expect(
      copyProblems('You get 30% of each sale. Shares are after sales tax and card fees.'),
    ).toHaveLength(1);
    // A slot, "percent" and a decimal percentage are percentages too.
    for (const text of [
      'You get {{creator_pct}}% of each sale.',
      'Get thirty percent of sales.',
      'Get 12.5 % of every copy you sell, on all sales.',
    ]) {
      expect(copyProblems(text)).toHaveLength(1);
    }
    for (const phrase of BANNED_PHRASES) {
      expect(copyProblems(`Something ${phrase.toUpperCase()} here.`)).toContain(`says "${phrase}"`);
    }
  });

  it('knows a dispute rate from a share', () => {
    const rate = 'More than 1% of your sales in the last 90 days were disputed';
    expect(copyProblems(`${rate}, and at least 3 of them.`)).toEqual([]);
    expect(copyProblems('You keep 30% of your sales, even if they were disputed.')).toHaveLength(1);
  });

  it('passes every pitch line in design 9.4, the milestones and the chat replies', () => {
    const pitch = section('### 9.4 The money pitch');
    const lines = [
      ...lastColumn(pitch),
      ...[...pitch.matchAll(/^\d\. (.+)$/gm)].map((m) => m[1] ?? ''),
      /"(I earn a commission[^"]+)"/.exec(pitch)?.[1] ?? '',
      ...lastColumn(section('### 9.3 Empty states, errors and success')),
      ...lastColumn(section('### 8.5 Chat command replies'))
        .map((cell) => cell)
        .filter((cell) => !/^\d/.test(cell)),
    ];
    expect(lines.length).toBeGreaterThan(30);
    expect(lines).toContain(
      "Get 30% of each sale after sales tax and card fees. On {{game.horror.name}} that's about {{per_sale.horror}} a copy. Free to join.",
    );
    for (const line of lines)
      expect({ line, problems: copyProblems(line) }).toEqual({ line, problems: [] });
  });

  it('splits sentences the way a reader does', () => {
    expect(sentences('Buy for $26.99 today. Then play!  Done?\nYes')).toEqual([
      'Buy for $26.99 today.',
      'Then play!',
      'Done?',
      'Yes',
    ]);
  });

  it('reads the strings, templates and JSX text a file can show, and skips SQL and comments', () => {
    const found = stringsInSource(
      'page.tsx',
      [
        "import x from './earn up to';",
        '// passive income in a comment',
        "const sql = tx`SELECT '30% of the price'`;",
        "const a = 'plain';",
        'const b = `You get ${pct}% of their sales`;',
        'export const C = () => <p>Get <strong>30%</strong> of each {name} sale</p>;',
      ].join('\n'),
    ).map((s) => s.text);
    expect(found).toEqual(
      expect.arrayContaining([
        'plain',
        'You get {{x}}% of their sales',
        'Get 30% of each {{x}} sale',
      ]),
    );
    expect(found.join(' ')).not.toMatch(/earn up to|passive income|30% of the price/);
  });

  it('finds no problem in any UI string, email or chat template in the repository', async () => {
    const strings = await collectCopy(root);
    expect(strings.length).toBeGreaterThan(100);
    // Every folder of web UI is read: pages, the chrome, the console's and the store's parts.
    const files = new Set(strings.map((s) => s.file));
    for (const folder of ['app/', 'chrome/', 'console-ui/', 'storefront/', 'lib/']) {
      expect([...files].some((file) => file.startsWith(`apps/web/${folder}`))).toBe(true);
    }
    expect([...files].some((file) => /\/(e2e|node_modules|\.next)\//.test(file))).toBe(false);
    const problems = strings.flatMap((s) =>
      copyProblems(s.text).map((problem) => `${s.file}:${s.line} ${problem}`),
    );
    expect(problems).toEqual([]);
    // It reads every file of the site: seconds on a busy machine.
  }, 60_000);
});
