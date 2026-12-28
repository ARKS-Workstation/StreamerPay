import { basename, isAbsolute, relative, sep } from 'node:path';

/** Number of acceptance tests in plan section 16. */
export const ACCEPTANCE_TEST_COUNT = 48;

/** The title of a test, or of a group of tests, carries a number when it starts with `AT-NN`. */
const TITLE_PATTERN = /^AT-(\d{2})(?!\d)/;

export type AtStatus = 'missing' | 'passing' | 'failing';

export interface AtResult {
  number: number;
  status: AtStatus;
  /** Every test carrying this number, as "file > describe > title: status". */
  tests: string[];
  /** The file of each of them. */
  files: string[];
}

/** The subset of Vitest's JSON reporter output this report reads. */
export interface VitestJsonReport {
  testResults: {
    name: string;
    assertionResults: {
      title: string;
      /** The groups that the test stands in, from the outermost to its own. */
      ancestorTitles?: string[];
      fullName: string;
      status: string;
    }[];
  }[];
}

export function atLabel(n: number): string {
  return `AT-${String(n).padStart(2, '0')}`;
}

/** Reads the acceptance-test number from a title, if it has one. */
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
  const byNumber = new Map<number, Omit<AtResult, 'number' | 'status'> & { statuses: string[] }>();

  for (const file of report.testResults) {
    for (const test of file.assertionResults) {
      // Its own number comes first, then that of the group closest to it.
      const titles = [test.title, ...(test.ancestorTitles ?? []).toReversed()];
      const n = titles.map(atNumberOf).find((number) => number !== undefined);
      if (n === undefined) continue;
      const entry = byNumber.get(n) ?? { statuses: [], tests: [], files: [] };
      entry.statuses.push(test.status);
      entry.files.push(file.name);
      entry.tests.push(`${file.name} > ${test.fullName}: ${test.status}`);
      byNumber.set(n, entry);
    }
  }

  const results: AtResult[] = [];
  for (let n = 1; n <= ACCEPTANCE_TEST_COUNT; n += 1) {
    const entry = byNumber.get(n);
    if (!entry) {
      results.push({ number: n, status: 'missing', tests: [], files: [] });
      continue;
    }
    const { statuses, tests, files } = entry;
    const status = statuses.every((one) => one === 'passed') ? 'passing' : 'failing';
    results.push({ number: n, status, tests, files });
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

const countsOf = (results: readonly AtResult[], words: Record<AtStatus, string>): string =>
  (['passing', 'failing', 'missing'] as const)
    .map((status) => `${results.filter((r) => r.status === status).length} ${words[status]}`)
    .join(', ');

export function formatReport(results: AtResult[]): string {
  const lines = results.map((r) => {
    const count = r.tests.length === 1 ? '1 test' : `${r.tests.length} tests`;
    return `${atLabel(r.number)}  ${r.status.padEnd(7)}${r.status === 'missing' ? '' : `  (${count})`}`;
  });
  lines.push('', countsOf(results, { passing: 'passing', failing: 'failing', missing: 'missing' }));
  for (const r of results.filter((x) => x.status === 'failing')) {
    lines.push('', `${atLabel(r.number)} failing:`, ...r.tests.map((t) => `  ${t}`));
  }
  return lines.join('\n');
}

/** What plan section 16 says of each number, in its own words; throws when one is not there. */
export function readStatements(plan: string): ReadonlyMap<number, string> {
  const [, section = ''] = /^## 16\.[^\n]*\n(.*?)(?=^## |$(?![\s\S]))/ms.exec(plan) ?? [];
  const statements = new Map<number, string>();
  for (const [, n, says = ''] of section.matchAll(/^(\d+)\. (.+)$/gm)) {
    statements.set(Number(n), says.trim());
  }
  for (let n = 1; n <= ACCEPTANCE_TEST_COUNT; n += 1) {
    if (!statements.has(n)) throw new Error(`Plan section 16 has no number ${n}`);
  }
  return statements;
}

/** What a report for the repository says besides its results. */
export interface ReportOf {
  /** The commit that the tests ran on. */
  commit: string;
  /** Whether files had changed since that commit. */
  changed: boolean;
  /** `readStatements` of the plan. */
  statements: ReadonlyMap<number, string>;
  /** The repository's folder, which the report does not name. */
  root: string;
  /** The numbers that have to pass, as they were asked for. */
  required?: string | undefined;
}

const WORDS: Readonly<Record<AtStatus, string>> = {
  passing: 'Passed',
  failing: '**Failed**',
  missing: 'No test',
};

/** The files that carry a number, each once, with how many tests of it there are if several. */
function carriedBy(files: readonly string[], root: string): string {
  const inRepository = files.map((file) => {
    if (!isAbsolute(file)) return file;
    const path = relative(root, file);
    return path.startsWith('..') ? basename(file) : path.split(sep).join('/');
  });
  return [...new Set(inRepository)]
    .sort()
    .map((file) => {
      const count = inRepository.filter((one) => one === file).length;
      return count > 1 ? `\`${file}\` (${count})` : `\`${file}\``;
    })
    .join('<br>');
}

/**
 * The results as a page of the repository (`docs/acceptance-report.md`): what the plan says, the tests
 * that carry it, and whether they passed. The same run on another machine or day gives the same page.
 */
export function markdownReport(
  results: readonly AtResult[],
  { commit, changed, statements, root, required }: ReportOf,
): string {
  const cell = (text: string) => text.replaceAll('|', '\\|');
  const rows = results.map(({ number, status, files }) =>
    [
      atLabel(number),
      cell(statements.get(number) ?? ''),
      carriedBy(files, root),
      WORDS[status],
    ].join(' | '),
  );
  const facts = [
    `- **Commit:** \`${commit}\`${changed ? ', with changes that were not committed' : ''}`,
    `- **Result:** ${countsOf(results, { passing: 'passed', failing: 'failed', missing: 'without a test' })}`,
  ];
  if (required) {
    const unmet = unmetRequirements([...results], parseRequire(required));
    const went =
      unmet.length === 0
        ? 'All of them passed.'
        : `Not passed: ${unmet.map((r) => atLabel(r.number)).join(', ')}.`;
    facts.push(`- **Required:** ${required}. ${went}`);
  }
  const table = [
    'Number | What the plan says | Carried by | Result',
    '--- | --- | --- | ---',
    ...rows,
  ];
  return `# Acceptance report

The acceptance tests of plan section 16. \`pnpm at:report --out\` writes this page: do not change it by hand.

${facts.join('\n')}

${table.map((row) => `| ${row} |`).join('\n')}
`;
}
