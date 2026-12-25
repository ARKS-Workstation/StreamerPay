import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  atLabel,
  formatReport,
  parseRequire,
  summarize,
  unmetRequirements,
  type VitestJsonReport,
} from './report';

/**
 * pnpm at:report [--require 1-3,11] [--from vitest-report.json]
 *
 * Without --from it runs the whole Vitest suite with the JSON reporter, then reports
 * AT-01 to AT-48. With --require it exits 1 unless every listed number passes.
 */
function main(argv: string[]): number {
  let requireSpec: string | undefined;
  let from: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--require') requireSpec = argv[++i];
    else if (arg?.startsWith('--require=')) requireSpec = arg.slice('--require='.length);
    else if (arg === '--from') from = argv[++i];
    else if (arg?.startsWith('--from=')) from = arg.slice('--from='.length);
    else if (arg === '--') continue;
    else {
      console.error(`Unknown argument: ${arg}`);
      return 2;
    }
  }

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
