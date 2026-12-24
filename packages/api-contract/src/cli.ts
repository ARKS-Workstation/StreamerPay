import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

import { renderOpenApi } from './openapi';

/**
 * The OpenAPI file of the game API, generated from the TypeBox schemas (plan 8.1).
 *
 *   pnpm api:contract        writes packages/api-contract/openapi.v1.json
 *   pnpm api:contract:check  exits 1 if the committed file differs from the generated one
 */
export const OPENAPI_FILE = join(import.meta.dirname, '..', 'openapi.v1.json');

/** Where the file differs from the generated text: its first differing line, or null if it is current. */
export async function firstDifference(file = OPENAPI_FILE): Promise<string | null> {
  const expected = renderOpenApi();
  const actual = await readFile(file, 'utf8').catch(() => null);
  if (actual === null) return 'the file is missing';
  if (actual === expected) return null;
  const lines = actual.split('\n');
  const line = expected.split('\n').findIndex((text, index) => text !== lines[index]);
  return `the first difference is on line ${(line === -1 ? lines.length : line) + 1}`;
}

/** Runs the command and returns its exit code. */
export async function main(argv: readonly string[], file = OPENAPI_FILE): Promise<number> {
  const name = relative(process.cwd(), file);
  if (!argv.includes('--check')) {
    await writeFile(file, renderOpenApi());
    console.info(`Wrote ${name}.`);
    return 0;
  }
  const difference = await firstDifference(file);
  if (difference === null) {
    console.info(`${name} matches the schemas.`);
    return 0;
  }
  console.error(`${name} does not match the schemas: ${difference}. Run pnpm api:contract.`);
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
