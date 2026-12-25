import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * A component names its classes by `styles.name`. One that its stylesheet does not have gives neither
 * an error nor a style, so what was meant to be drawn is not there, and only an eye would notice.
 */

const ROOT = join(import.meta.dirname, '../..');
/** What is built or installed, and the browser's checks. */
const SKIPPED = new Set(['node_modules', '.next', 'dist', 'e2e']);

const componentsIn = (folder: string): string[] =>
  readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : componentsIn(path);
    return entry.name.endsWith('.tsx') ? [path] : [];
  });
const components = [...componentsIn('apps/web'), ...componentsIn('packages/ui/src')];

/** The stylesheets that a component imports, each with the name it has there. */
const sheetsOf = (file: string, source: string) =>
  [...source.matchAll(/^import (\w+) from '(\..+\.module\.css)';$/gm)].map(
    ([, name = '', path = '']) => ({ name, sheet: join(ROOT, dirname(file), path) }),
  );

const classesIn = (css: string) =>
  new Set(
    [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/\.([a-z_][\w-]*)/gi)].map(
      ([, name]) => name,
    ),
  );

describe('the classes of the components', () => {
  it('are all in their stylesheets', () => {
    const missing = components.flatMap((file) => {
      const source = readFileSync(join(ROOT, file), 'utf8');
      return sheetsOf(file, source).flatMap(({ name, sheet }) => {
        const has = classesIn(readFileSync(sheet, 'utf8'));
        // Not the import itself, whose path may hold the same word.
        const used = source
          .replace(/^import .*$/gm, '')
          .matchAll(new RegExp(`\\b${name}\\.(\\w+)`, 'g'));
        return [...new Set([...used].map(([, one = '']) => one))]
          .filter((one) => !has.has(one))
          .map((one) => `${file}: ${name}.${one} is not in ${relative(ROOT, sheet)}`);
      });
    });
    expect(missing).toEqual([]);
    // The walk itself still finds them.
    expect(components.length).toBeGreaterThan(200);
  });
});
