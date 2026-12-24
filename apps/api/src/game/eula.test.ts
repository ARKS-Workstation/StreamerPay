import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Eula } from '@sp/api-contract';
import { Value } from 'typebox/value';
import { describe, expect, it } from 'vitest';

import { currentEula } from './eula';

const ORIGIN = 'https://streamerpay.example';
const FILE = join(import.meta.dirname, '../../../../content/legal/eula.md');

describe('the licence agreement in force (plan 8.1)', () => {
  it('is the one the website shows, by the version at the head of its text', () => {
    const eula = currentEula(ORIGIN);
    expect(Value.Check(Eula, eula)).toBe(true);
    expect(eula.url).toBe('https://streamerpay.example/terms/game-licence');
    expect(readFileSync(FILE, 'utf8').split('\n')).toContain(`version: '${eula.version}'`);
  });

  it('is read whichever way the head writes it, and only from the head', () => {
    const versionOf = (...lines: string[]) => currentEula(ORIGIN, lines.join('\n')).version;
    expect(versionOf('---', 'document: eula', 'version: 1.0.0', '---', '')).toBe('1.0.0');
    expect(versionOf('---', 'version: "2027-01-15"', 'status: final', '---', '')).toBe(
      '2027-01-15',
    );
    expect(versionOf('---\r', "version: '1.0.0'\r", '---\r', '')).toBe('1.0.0');
    for (const text of [
      ['---', 'document: eula', '---', '', 'version: 1.0.0', '---', ''],
      ['---', 'version: one of many', '---', ''],
      ['version: 1.0.0', ''],
      [''],
    ]) {
      expect(() => versionOf(...text)).toThrow('does not say its version');
    }
  });
});
