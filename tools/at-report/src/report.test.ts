import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  atNumberOf,
  formatReport,
  markdownReport,
  parseRequire,
  readStatements,
  summarize,
  unmetRequirements,
  type VitestJsonReport,
} from './report';

function report(tests: [title: string, status: string][]): VitestJsonReport {
  return {
    testResults: [
      {
        name: 'fixture.test.ts',
        assertionResults: tests.map(([title, status]) => ({ title, fullName: title, status })),
      },
    ],
  };
}

describe('acceptance-test report', () => {
  it('reads the number only from titles that start with AT-NN', () => {
    expect(atNumberOf('AT-06 a full refund nets every line to zero')).toBe(6);
    expect(atNumberOf('AT-48')).toBe(48);
    expect(atNumberOf('covers AT-06')).toBeUndefined();
    expect(atNumberOf('AT-6 short number')).toBeUndefined();
    expect(atNumberOf('AT-061 too long')).toBeUndefined();
    expect(atNumberOf('AT-49 out of range')).toBeUndefined();
    expect(atNumberOf('AT-00 out of range')).toBeUndefined();
  });

  it('takes the number of a whole group, unless a test has its own', () => {
    const test = (title: string, ancestorTitles: string[], status = 'passed') => ({
      ...{ title, ancestorTitles, status },
      fullName: [...ancestorTitles, title].join(' '),
    });
    const results = summarize({
      testResults: [
        {
          name: 'fixture.test.ts',
          assertionResults: [
            test('in a link', ['links', 'AT-41 never fetches a private address']),
            test('behind a redirect', ['AT-41 never fetches a private address'], 'failed'),
            test('AT-40 its own', ['AT-41 never fetches a private address']),
            test('the inner one', ['AT-01 outer', 'AT-02 inner']),
            test('none', ['about AT-03']),
          ],
        },
      ],
    });
    const carried = results.filter(({ status }) => status !== 'missing');
    expect(carried.map(({ number, status, tests }) => [number, status, tests.length])).toEqual([
      [2, 'passing', 1],
      [40, 'passing', 1],
      [41, 'failing', 2],
    ]);
  });

  it('marks numbers missing, passing, failing and partly failing', () => {
    const results = summarize(
      report([
        ['AT-01 passes alone', 'passed'],
        ['AT-02 first of two', 'passed'],
        ['AT-02 second of two', 'passed'],
        ['AT-03 fails', 'failed'],
        ['AT-04 one passes', 'passed'],
        ['AT-04 one fails', 'failed'],
        ['AT-05 skipped counts as failing', 'skipped'],
        ['AT-07 todo counts as failing', 'todo'],
        ['not an acceptance test', 'failed'],
      ]),
    );

    const status = (n: number) => results.find((r) => r.number === n)?.status;
    expect(results).toHaveLength(48);
    expect(status(1)).toBe('passing');
    expect(status(2)).toBe('passing');
    expect(status(3)).toBe('failing');
    expect(status(4)).toBe('failing');
    expect(status(5)).toBe('failing');
    expect(status(6)).toBe('missing');
    expect(status(7)).toBe('failing');
    expect(results.find((r) => r.number === 2)?.tests).toHaveLength(2);
  });

  it('parses --require lists and ranges', () => {
    expect(parseRequire('1-3,11')).toEqual([1, 2, 3, 11]);
    expect(parseRequire(' 6 , 6,2 ')).toEqual([2, 6]);
    expect(() => parseRequire('0')).toThrow();
    expect(() => parseRequire('47-49')).toThrow();
    expect(() => parseRequire('3-1')).toThrow();
    expect(() => parseRequire('a')).toThrow();
    expect(() => parseRequire('')).toThrow();
  });

  it('lists the required numbers that are not passing', () => {
    const results = summarize(
      report([
        ['AT-01 ok', 'passed'],
        ['AT-02 broken', 'failed'],
      ]),
    );
    expect(unmetRequirements(results, [1]).map((r) => r.number)).toEqual([]);
    expect(unmetRequirements(results, [1, 2, 3]).map((r) => [r.number, r.status])).toEqual([
      [2, 'failing'],
      [3, 'missing'],
    ]);
    expect(formatReport(results)).toContain('1 passing, 1 failing, 46 missing');
  });

  describe('as a page of the repository', () => {
    const plan = readFileSync(
      join(import.meta.dirname, '..', '..', '..', 'docs', 'build-plan.md'),
      'utf8',
    );
    const ran = (folder: string): VitestJsonReport => ({
      testResults: (
        [
          ['packages/ledger/src/worked.test.ts', ['AT-01 the table', 'AT-01 the examples']],
          ['apps/worker/src/replay.test.ts', ['AT-01 by the handlers', 'AT-03 broken']],
        ] as const
      ).map(([file, titles]) => ({
        name: join(folder, file),
        assertionResults: titles.map((title) => ({
          ...{ title, fullName: title },
          status: title.includes('broken') ? 'failed' : 'passed',
        })),
      })),
    });
    const about = {
      ...{ commit: 'abc123', changed: false, root: '/work/repository' },
      statements: new Map([
        [1, 'The table reproduces to the cent.'],
        [2, 'Lines sum to N | nothing is negative.'],
        [3, 'At N = $8.01 the total is $4.01.'],
      ]),
    };
    const page = (more: Partial<Parameters<typeof markdownReport>[1]> = {}) =>
      markdownReport(summarize(ran(more.root ?? about.root)).slice(0, 3), { ...about, ...more });

    it('has a line for each number: what the plan says, which files carry it, and how it went', () => {
      expect(page({ required: '1,3' })).toBe(`# Acceptance report

The acceptance tests of plan section 16. \`pnpm at:report --out\` writes this page: do not change it by hand.

- **Commit:** \`abc123\`
- **Result:** 1 passed, 1 failed, 1 without a test
- **Required:** 1,3. Not passed: AT-03.

| Number | What the plan says | Carried by | Result |
| --- | --- | --- | --- |
| AT-01 | The table reproduces to the cent. | \`apps/worker/src/replay.test.ts\`<br>\`packages/ledger/src/worked.test.ts\` (2) | Passed |
| AT-02 | Lines sum to N \\| nothing is negative. |  | No test |
| AT-03 | At N = $8.01 the total is $4.01. | \`apps/worker/src/replay.test.ts\` | **Failed** |
`);
      expect(page({ required: '1' })).toContain('- **Required:** 1. All of them passed.\n');
      expect(page()).not.toContain('Required');
      expect(page({ changed: true })).toContain('`abc123`, with changes that were not committed');
    });

    it('is the same whichever machine it ran on, and in whatever order', () => {
      expect(page({ root: '/home/somebody/else' })).toBe(page());
      const { testResults } = ran(about.root);
      const other = summarize({ testResults: [...testResults].reverse() });
      expect(markdownReport(other.slice(0, 3), about)).toBe(page());
      // A file from somewhere else goes by its name alone.
      const strange = markdownReport(summarize(ran('/another/place')).slice(0, 3), about);
      expect(strange).toContain('| `replay.test.ts`<br>`worked.test.ts` (2) |');
    });

    it('takes what a number says from the plan, and misses none', () => {
      const statements = readStatements(plan);
      expect(statements.size).toBe(48);
      expect(statements.get(3)).toBe('At N = $8.01 the boosted streamer total is $4.01.');
      expect(statements.get(48)).toMatch(/^A model draft containing a digit, .* is rejected\.$/);
      expect(() => readStatements(plan.replace('\n48. ', '\n'))).toThrow('no number 48');
      expect(() => readStatements('# Another plan')).toThrow('no number 1');
    });
  });

  // Five starts of the command line, which take a while on a busy machine.
  it(
    'exits non-zero from the command line unless every required number passes',
    { timeout: 60_000 },
    () => {
      const dir = mkdtempSync(join(tmpdir(), 'sp-at-test-'));
      try {
        const file = join(dir, 'report.json');
        writeFileSync(
          file,
          JSON.stringify(
            report([
              ['AT-01 ok', 'passed'],
              ['AT-02 broken', 'failed'],
            ]),
          ),
        );
        const cli = join(import.meta.dirname, 'cli.ts');
        const runCli = (...args: string[]) =>
          spawnSync('pnpm', ['exec', 'tsx', cli, '--from', file, ...args], { encoding: 'utf8' });

        const out = join(dir, 'page.md');
        expect(runCli('--require', '1', '--out', out).status).toBe(0);
        const page = readFileSync(out, 'utf8');
        expect(page).toMatch(/^- \*\*Commit:\*\* `[0-9a-f]{40}`/m);
        expect(page.match(/^\| AT-\d\d \| .+ \| .* \| .+ \|$/gm)).toHaveLength(48);
        expect(page).not.toContain(dir);
        expect(runCli('--something', 'else').status).toBe(2);
        expect(runCli('--require', '1-2').status).toBe(1);
        expect(runCli('--require', '3').status).toBe(1);
        expect(runCli().status).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
