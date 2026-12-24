import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  atNumberOf,
  formatReport,
  parseRequire,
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

  // Four starts of the command line, which take a while on a busy machine.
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

        expect(runCli('--require', '1').status).toBe(0);
        expect(runCli('--require', '1-2').status).toBe(1);
        expect(runCli('--require', '3').status).toBe(1);
        expect(runCli().status).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
