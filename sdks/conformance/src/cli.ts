import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { buildVectors, newTestKeys, type KeysFile, type TestKey } from './vectors';

/**
 * `pnpm conformance:vectors` writes the test vectors again from the committed TEST keys, and
 * changes nothing if they are current. With `--new-keys` it makes new TEST keys first.
 */
export const VECTORS_DIR = join(import.meta.dirname, '..', 'vectors');

export const readTestKeys = async (): Promise<TestKey[]> =>
  (JSON.parse(await readFile(join(VECTORS_DIR, 'TEST-keys.json'), 'utf8')) as KeysFile).keys;

/** The text of every vector file, by name. */
export const vectorFiles = (keys: readonly TestKey[]): [string, string][] =>
  Object.entries(buildVectors(keys)).map(([name, content]) => [
    name,
    `${JSON.stringify(content, null, 2)}\n`,
  ]);

if (process.argv[1] === import.meta.filename) {
  const keys = process.argv.includes('--new-keys') ? newTestKeys() : await readTestKeys();
  await mkdir(VECTORS_DIR, { recursive: true });
  for (const [name, text] of vectorFiles(keys)) {
    await writeFile(join(VECTORS_DIR, name), text);
    console.info(`Wrote ${join(VECTORS_DIR, name)}`);
  }
}
