/**
 * The speed and accessibility budget of the pages a viewer or a streamer sees first (design 11,
 * 12.7). Lighthouse opens each on the production build as a mid-range phone over 4G, its mobile
 * setting. Run `next build` first, then `pnpm --filter @sp/web check:performance`, with paths to
 * check only those. It exits 1 when a page is over budget, and leaves every page's report in
 * `test-results/lighthouse`.
 */
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { launch } from 'chrome-launcher';
import lighthouse, { generateReport, type Result } from 'lighthouse';

import { serverEnvironment } from '../e2e/support/server-env';

const PAGES = ['/', '/games/horror', '/c/maya', '/join'];
const BUDGET = { performance: 90, accessibility: 95, lcpMs: 2500, fontFiles: 4 } as const;
/** Of each page the middle one of these counts: one slow moment of the machine decides nothing. */
const RUNS = 3;
/**
 * How fast a mid-range phone is on Lighthouse's own scale: its mobile setting slows a computer that
 * scores 1,500 to 2,000 down four times. A slower or busier one is slowed down less, so that it is
 * the same phone on every machine.
 */
const PHONE_SPEED = 440;
const REPORTS = join(import.meta.dirname, '..', 'test-results', 'lighthouse');

const port = Number(process.env.E2E_PORT ?? 3100) + 90;
const origin = `http://localhost:${port}`;

interface Measured {
  performance: number;
  accessibility: number;
  lcpMs: number;
  fontFiles: number;
}

const percent = (score: number | null | undefined) => Math.round((score ?? 0) * 100);

function measured(result: Result): Measured {
  const requests = result.audits['network-requests']?.details;
  const items =
    requests && 'items' in requests ? (requests.items as { resourceType?: string }[]) : [];
  return {
    performance: percent(result.categories.performance?.score),
    accessibility: percent(result.categories.accessibility?.score),
    lcpMs: Math.round(result.audits['largest-contentful-paint']?.numericValue ?? Infinity),
    fontFiles: items.filter(({ resourceType }) => resourceType === 'Font').length,
  };
}

/** What a page misses of the budget, in words; empty when it keeps to it. */
function overBudget({ performance, accessibility, lcpMs, fontFiles }: Measured): string[] {
  return [
    performance < BUDGET.performance && `performance is under ${BUDGET.performance}`,
    accessibility < BUDGET.accessibility && `accessibility is under ${BUDGET.accessibility}`,
    lcpMs >= BUDGET.lcpMs && `the largest part shows after ${BUDGET.lcpMs / 1000} s`,
    fontFiles > BUDGET.fontFiles && `it loads more than ${BUDGET.fontFiles} font files`,
  ].filter((miss) => miss !== false);
}

/** The audits of a category that a page does not pass, the heaviest first. */
function lost(result: Result, category: 'performance' | 'accessibility'): string[] {
  return [...(result.categories[category]?.auditRefs ?? [])]
    .filter(({ id, weight }) => weight > 0 && (result.audits[id]?.score ?? 1) < 0.9)
    .sort((a, b) => b.weight - a.weight)
    .map(({ id }) => {
      const audit = result.audits[id];
      return `${category}: ${audit?.title ?? id}${audit?.displayValue ? ` (${audit.displayValue})` : ''}`;
    });
}

async function started(server: ReturnType<typeof spawn>): Promise<void> {
  for (let waited = 0; waited < 120_000; waited += 500) {
    if (server.exitCode !== null) throw new Error('The server stopped before it was ready.');
    const answer = await fetch(`${origin}/healthz`).catch(() => null);
    if (answer?.ok) return;
    await sleep(500);
  }
  throw new Error('The server was not ready after two minutes.');
}

const server = spawn(process.execPath, ['--import', 'tsx', 'scripts/e2e-server.ts'], {
  cwd: join(import.meta.dirname, '..'),
  env: { ...process.env, ...serverEnvironment(port), E2E_SERVER: 'production', LOG_LEVEL: 'warn' },
  stdio: ['ignore', 'inherit', 'inherit'],
});
const stopped = new Promise((resolve) => server.once('exit', resolve));

let failed = false;
try {
  await started(server);
  await mkdir(REPORTS, { recursive: true });
  const chrome = await launch({
    chromePath: process.env.CHROME_PATH ?? '/usr/bin/google-chrome',
    chromeFlags: ['--headless=new'],
  });
  let machineSpeed = 4 * PHONE_SPEED;
  const open = async (path: string): Promise<Result> => {
    const run = await lighthouse(`${origin}${path}`, {
      port: chrome.port,
      logLevel: 'error',
      onlyCategories: ['performance', 'accessibility'],
      throttling: { cpuSlowdownMultiplier: Math.max(1, machineSpeed / PHONE_SPEED) },
    });
    if (!run || run.lhr.runtimeError) {
      throw new Error(`${path}: ${run?.lhr.runtimeError?.message ?? 'Lighthouse gave no result.'}`);
    }
    machineSpeed = run.lhr.environment.benchmarkIndex;
    return run.lhr;
  };
  try {
    const asked = process.argv.slice(2);
    for (const path of asked.length ? asked : PAGES) {
      // Not counted: the server makes the sizes of the page's pictures, and we learn how fast this
      // machine is at the moment.
      await open(path);
      const runs: Result[] = [];
      while (runs.length < RUNS) runs.push(await open(path));
      runs.sort((a, b) => measured(a).performance - measured(b).performance);
      const middle = runs[Math.floor(RUNS / 2)];
      if (!middle) continue;
      const page = measured(middle);
      const misses = overBudget(page);
      if (misses.length > 0) failed = true;
      const name = path === '/' ? 'home' : path.slice(1).replaceAll(/[^a-z0-9]+/g, '-');
      await writeFile(join(REPORTS, `${name}.html`), generateReport(middle, 'html'));
      console.info(
        `${misses.length > 0 ? 'FAIL' : 'ok  '} ${path}: performance ${page.performance}, ` +
          `accessibility ${page.accessibility}, largest part after ${(page.lcpMs / 1000).toFixed(2)} s, ` +
          `${page.fontFiles} font files (slowed down ${middle.configSettings.throttling.cpuSlowdownMultiplier.toFixed(1)} times)`,
      );
      for (const miss of misses) console.error(`     ${miss}`);
      if (misses.length > 0) {
        for (const line of [...lost(middle, 'performance'), ...lost(middle, 'accessibility')]) {
          console.error(`     ${line}`);
        }
      }
    }
  } finally {
    chrome.kill();
  }
} finally {
  server.kill('SIGTERM');
  await stopped;
}
process.exit(failed ? 1 : 0);
