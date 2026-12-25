import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import {
  atLabel,
  formatReport,
  markdownReport,
  parseRequire,
  readStatements,
  summarize,
  unmetRequirements,
  type VitestJsonReport,
} from './report';

const ROOT = join(import.meta.dirname, '..', '..', '..');

/**
 * pnpm at:report [--require 1-3,11] [--from vitest-report.json] [--out docs/acceptance-report.md]
 *
 * Without --from it runs the whole Vitest suite with the JSON reporter, then reports
 * AT-01 to AT-48. With --require it exits 1 unless every listed number passes. With --out it also
 * writes the result as a page, with the commit that is checked out.
 */
function main(argv: string[]): number {
  const text = { type: 'string' } as const;
  let options: Partial<Record<'require' | 'from' | 'out', string | undefined>>;
  try {
    options = parseArgs({
      args: argv.filter((arg) => arg !== '--'),
      options: { require: text, from: text, out: text },
    }).values;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 2;
  }
  const { require: requireSpec, from, out } = options;

  const required = requireSpec === undefined ? undefined : parseRequire(requireSpec);

  let report: VitestJsonReport;
  let suiteExit = 0;
  if (from) {
    report = JSON.parse(readFileSync(from, 'utf8')) as VitestJsonReport;
  } else {
    const dir = mkdtempSync(join(tmpdir(), 'sp-at-'));
    const output = join(dir, 'vitest.json');
    try {
      const run = spawnSync(
        'pnpm',
        [
          'exec',
          'vitest',
          'run',
          // As `pnpm test`.
          '--testTimeout=20000',
          '--hookTimeout=30000',
          '--reporter=dot',
          '--reporter=json',
          `--outputFile.json=${output}`,
        ],
        { stdio: 'inherit' },
      );
      suiteExit = run.status ?? 1;
      report = JSON.parse(readFileSync(output, 'utf8')) as VitestJsonReport;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const results = summarize(report);
  console.info(formatReport(results));
  if (out) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' });
    // The page itself may be there from the time before.
    const own = relative(ROOT, resolve(out));
    const changes = git('status', '--porcelain')
      .split('\n')
      .filter((line) => line.length > 0);
    const page = markdownReport(results, {
      commit: git('rev-parse', 'HEAD').trim(),
      changed: changes.some((line) => line.slice(3) !== own),
      statements: readStatements(readFileSync(join(ROOT, 'docs', 'build-plan.md'), 'utf8')),
      root: ROOT,
      required: requireSpec,
    });
    writeFileSync(out, page);
    console.info(`\nWrote ${out}`);
  }

  if (required) {
    const unmet = unmetRequirements(results, required);
    if (unmet.length > 0) {
      console.error(
        `\nRequired but not passing: ${unmet.map((r) => `${atLabel(r.number)} (${r.status})`).join(', ')}`,
      );
      return 1;
    }
    console.info(`\nAll required acceptance tests pass: ${required.map(atLabel).join(', ')}`);
    return 0;
  }

  const failing = results.some((r) => r.status === 'failing');
  return failing || suiteExit !== 0 ? 1 : 0;
}

process.exitCode = main(process.argv.slice(2));
