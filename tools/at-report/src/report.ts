/** Number of acceptance tests in plan section 16. */
export const ACCEPTANCE_TEST_COUNT = 48;

/** A test title carries an acceptance-test number when it starts with `AT-NN`. */
const TITLE_PATTERN = /^AT-(\d{2})(?!\d)/;

export type AtStatus = 'missing' | 'passing' | 'failing';

export interface AtResult {
  number: number;
  status: AtStatus;
  /** Every test carrying this number, as "file > describe > title: status". */
  tests: string[];
}

/** The subset of Vitest's JSON reporter output this report reads. */
export interface VitestJsonReport {
  testResults: {
    name: string;
    assertionResults: {
      title: string;
      fullName: string;
      status: string;
    }[];
  }[];
}

export function atLabel(n: number): string {
  return `AT-${String(n).padStart(2, '0')}`;
}

/** Reads the acceptance-test number from a test title, if it has one. */
export function atNumberOf(title: string): number | undefined {
  const match = TITLE_PATTERN.exec(title);
  if (!match?.[1]) return undefined;
  const n = Number(match[1]);
  return n >= 1 && n <= ACCEPTANCE_TEST_COUNT ? n : undefined;
}

/**
 * A number passes when at least one test carries it and every test carrying it passed.
 * It fails when any of them failed or was skipped. It is missing when no test carries it.
 */
export function summarize(report: VitestJsonReport): AtResult[] {
  const byNumber = new Map<number, { statuses: string[]; tests: string[] }>();

  for (const file of report.testResults) {
    for (const test of file.assertionResults) {
      const n = atNumberOf(test.title);
      if (n === undefined) continue;
      const entry = byNumber.get(n) ?? { statuses: [], tests: [] };
      entry.statuses.push(test.status);
      entry.tests.push(`${file.name} > ${test.fullName}: ${test.status}`);
      byNumber.set(n, entry);
    }
  }

  const results: AtResult[] = [];
  for (let n = 1; n <= ACCEPTANCE_TEST_COUNT; n += 1) {
    const entry = byNumber.get(n);
    if (!entry) {
      results.push({ number: n, status: 'missing', tests: [] });
      continue;
    }
    const allPassed = entry.statuses.every((status) => status === 'passed');
    results.push({ number: n, status: allPassed ? 'passing' : 'failing', tests: entry.tests });
  }
  return results;
}

/** Parses a list such as "1-3,11" into acceptance-test numbers. */
export function parseRequire(spec: string): number[] {
  const numbers = new Set<number>();
  for (const raw of spec.split(',')) {
    const part = raw.trim();
    if (part === '') continue;
    const range = /^(\d+)-(\d+)$/.exec(part);
    const single = /^(\d+)$/.exec(part);
    let from: number;
    let to: number;
    if (range?.[1] && range[2]) {
      from = Number(range[1]);
      to = Number(range[2]);
    } else if (single?.[1]) {
      from = Number(single[1]);
      to = from;
    } else {
      throw new Error(`Cannot read "${part}" in --require; use numbers and ranges like 1-3,11`);
    }
    if (from < 1 || to > ACCEPTANCE_TEST_COUNT || from > to) {
      throw new Error(`"${part}" is outside AT-01 to AT-${ACCEPTANCE_TEST_COUNT}`);
    }
    for (let n = from; n <= to; n += 1) numbers.add(n);
  }
  if (numbers.size === 0) throw new Error('--require needs at least one number');
  return [...numbers].sort((a, b) => a - b);
}

/** The required numbers that are not passing. */
export function unmetRequirements(results: AtResult[], required: number[]): AtResult[] {
  const wanted = new Set(required);
  return results.filter((r) => wanted.has(r.number) && r.status !== 'passing');
}

export function formatReport(results: AtResult[]): string {
  const lines = results.map((r) => {
    const count = r.tests.length === 1 ? '1 test' : `${r.tests.length} tests`;
    return `${atLabel(r.number)}  ${r.status.padEnd(7)}${r.status === 'missing' ? '' : `  (${count})`}`;
  });
  const passing = results.filter((r) => r.status === 'passing').length;
  const failing = results.filter((r) => r.status === 'failing').length;
  const missing = results.filter((r) => r.status === 'missing').length;
  lines.push('', `${passing} passing, ${failing} failing, ${missing} missing`);
  for (const r of results.filter((x) => x.status === 'failing')) {
    lines.push('', `${atLabel(r.number)} failing:`, ...r.tests.map((t) => `  ${t}`));
  }
  return lines.join('\n');
}
