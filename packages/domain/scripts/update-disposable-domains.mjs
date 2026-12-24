/**
 * Refreshes `src/disposable-domains.ts`, the throwaway email services whose sign-ups do not count
 * (plan 9.5, T57), from the public-domain list `disposable-email-domains` on GitHub:
 *
 *   pnpm --filter @sp/domain disposable:update <commit>
 *
 * The list is copied in at a commit somebody has looked at, not installed or fetched while
 * running, so what it holds changes only in a commit of ours. The tests then check that no real
 * mail provider has slipped in.
 */
import { writeFile } from 'node:fs/promises';

const REPOSITORY = 'disposable-email-domains/disposable-email-domains';
const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

const commit = process.argv[2] ?? '';
if (!/^[0-9a-f]{40}$/.test(commit)) {
  console.error('Give the full commit of the list to take: disposable:update <commit>');
  process.exit(1);
}
const response = await fetch(
  `https://raw.githubusercontent.com/${REPOSITORY}/${commit}/disposable_email_blocklist.conf`,
);
if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
const lines = (await response.text()).split('\n').map((line) => line.trim().toLowerCase());
const domains = [...new Set(lines.filter(Boolean))].sort();
const odd = domains.filter((domain) => !DOMAIN.test(domain));
if (odd.length > 0) throw new Error(`Not domains: ${odd.slice(0, 5).join(', ')}`);
// A list cut short, or replaced by something else, is not one to take.
if (domains.length < 10_000) throw new Error(`Only ${domains.length} domains`);

await writeFile(
  new URL('../src/disposable-domains.ts', import.meta.url),
  `/**
 * Throwaway email services (plan 9.5, T57): the public-domain list (CC0 1.0) of
 * https://github.com/${REPOSITORY},
 * commit ${commit}.
 * Written by scripts/update-disposable-domains.mjs. Do not edit.
 */
export const DISPOSABLE_DOMAINS = \`
${domains.join('\n')}
\`;
`,
);
console.info(`${domains.length} domains`);
