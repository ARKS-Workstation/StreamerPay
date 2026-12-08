import { join } from 'node:path';

import { checkRepository, connectionBudget, CONNECTION_LIMIT } from './check';

/** `pnpm infra:check`: checks the App Platform specs and the connection budget. */
const root = join(import.meta.dirname, '..', '..', '..');
const problems = checkRepository(root);
const budget = connectionBudget(root, 1);
console.info(`Connection budget (one worker): ${budget.total} of ${CONNECTION_LIMIT}`);
for (const line of budget.lines)
  console.info(`  ${String(line.connections).padStart(2)}  ${line.what}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`- ${problem}`);
  console.error(`${problems.length} problem(s).`);
  process.exitCode = 1;
} else {
  console.info('Both specs pass.');
}
