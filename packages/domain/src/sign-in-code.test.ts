import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { uuidv7 } from './ids';
import { generateKeyEntry, parseKeyring } from './keys';
import { isSignInCode, newSignInCodeHash, readSignInCode, signInCode } from './sign-in-code';

const ring = (...entries: string[]) =>
  parseKeyring(entries.join(','), { min: 32, max: 32 }, 'SEALING_KEYS');

describe('a buyer’s sign-in code (plan 6.1 step 2)', () => {
  const old = generateKeyEntry(1);
  const made = (keys = ring(old), id = uuidv7()) => ({ id, codeHash: newSignInCodeHash(keys, id) });

  it('is six digits, and the same ones each time its email is written', () => {
    const row = made();
    const code = signInCode(ring(old), row);
    expect(code).toMatch(/^\d{6}$/);
    expect(signInCode(ring(old), row)).toBe(code);
    expect(isSignInCode(ring(old), row, code ?? '')).toBe(true);
  });

  it('is found in no hash without the key: neither a plain one nor one with another key', () => {
    const row = made();
    const code = signInCode(ring(old), row) ?? '';
    for (const plain of [code, `${row.id}${code}`, `${code}${row.id}`]) {
      expect(row.codeHash).not.toBe(createHash('sha256').update(plain).digest('hex'));
    }
    expect(signInCode(ring(generateKeyEntry(1)), row)).toBeNull();
    expect(isSignInCode(ring(generateKeyEntry(1)), row, code)).toBe(false);
  });

  it('is its own row’s only: another row’s code does not pass, and neither does another number', () => {
    const [one, two] = [made(), made()];
    const code = signInCode(ring(old), one) ?? '';
    expect(isSignInCode(ring(old), { ...two, codeHash: one.codeHash }, code)).toBe(false);
    const wrong = String((Number(code) + 1) % 1_000_000).padStart(6, '0');
    expect(isSignInCode(ring(old), one, wrong)).toBe(false);
  });

  it('still works after the key is rotated, and not once that key is gone', () => {
    const row = made();
    const code = signInCode(ring(old), row) ?? '';
    const next = generateKeyEntry(2);
    expect(signInCode(ring(next, old), row)).toBe(code);
    expect(isSignInCode(ring(next, old), row, code)).toBe(true);
    expect(isSignInCode(ring(next), row, code)).toBe(false);
  });

  it('is spread over all the numbers, with the leading zeros that belong to them', () => {
    const keys = ring(old);
    const codes = Array.from({ length: 4000 }, () => signInCode(keys, made(keys)) ?? '');
    expect(codes.every((code) => /^\d{6}$/.test(code))).toBe(true);
    // A tenth of them start with each digit: 400, and never as few as 280 or as many as 520 by
    // chance (six standard deviations).
    for (const digit of '0123456789') {
      const starting = codes.filter((code) => code.startsWith(digit)).length;
      expect(starting).toBeGreaterThan(280);
      expect(starting).toBeLessThan(520);
    }
  });

  it('is read however it is typed, and nothing else is one', () => {
    for (const typed of ['482913', ' 482913 ', '482 913', '482-913', '4 8 2 9 1 3\n']) {
      expect(readSignInCode(typed)).toBe('482913');
    }
    for (const typed of [
      '',
      '48291',
      '4829131',
      '48291a',
      'WDJB-MJHT',
      '４８２９１３',
      '-482913x',
    ]) {
      expect(readSignInCode(typed)).toBeNull();
    }
    expect(isSignInCode(ring(old), { id: uuidv7(), codeHash: 'nonsense' }, '482913')).toBe(false);
  });
});
