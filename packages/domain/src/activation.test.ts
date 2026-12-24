import { USER_CODE_ALPHABET } from '@sp/config';
import { describe, expect, it } from 'vitest';

import { cleanDeviceName, newUserCode, readUserCode } from './activation';

describe('user codes (plan 8.2, design Appendix B 6)', () => {
  it('are 8 consonants, every letter as likely in every place', () => {
    const codes = Array.from({ length: 4000 }, newUserCode);
    const counts = new Map<string, number>();
    for (const code of codes) {
      expect(code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/);
      for (const [place, letter] of [...code].entries()) {
        counts.set(`${place}${letter}`, (counts.get(`${place}${letter}`) ?? 0) + 1);
      }
    }
    // 200 expected for each of the 20 letters in each of the 8 places; 100 is 7 deviations away.
    expect(counts.size).toBe(8 * USER_CODE_ALPHABET.length);
    for (const count of counts.values()) {
      expect(count).toBeGreaterThan(100);
      expect(count).toBeLessThan(300);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('are read however a person types them', () => {
    for (const typed of ['WDJBMJHT', 'WDJB-MJHT', 'wdjb-mjht', ' wdjb mjht ', 'WDJB\u2013MJHT']) {
      expect(readUserCode(typed)).toBe('WDJBMJHT');
    }
    for (const typed of [
      '',
      'WDJB-MJH',
      'WDJB-MJHTT',
      'WDJB-MJHA', // no vowels
      'WDJB-MJH0', // no digits
      'WDJB_MJHT',
      'ＷＤＪＢＭＪＨＴ', // full-width letters
      "WDJBMJHT' OR 1=1",
      ' '.repeat(100_000),
    ]) {
      expect(readUserCode(typed)).toBeNull();
    }
  });
});

describe('device names', () => {
  it('stay as they are when there is nothing wrong with them', () => {
    for (const name of ['Living room PC', "Maya's MacBook Pro", '王小明的电脑', 'Kök-PC 🎮', 'х']) {
      expect(cleanDeviceName(name, 'windows')).toBe(name);
    }
  });

  it('cannot hide or reorder the text around them', () => {
    expect(cleanDeviceName('PC\r\n\r\nApproved by StreamerPay', 'windows')).toBe(
      'PC Approved by StreamerPay',
    );
    expect(cleanDeviceName('PC\u202e cba \u2066x\u200b\u0000\u001b[31m', 'windows')).toBe(
      'PC cba x[31m',
    );
    expect(cleanDeviceName(`PC${' \u200b'.repeat(40)}end`, 'windows')).toBe('PC end');
    // Half a character, which no database takes.
    expect(cleanDeviceName('PC \ud83d', 'windows')).toBe('PC');
  });

  it('are never empty, and never too long for their column', () => {
    for (const blank of ['', ' ', '\u0000', '\u200b\u200b', '\u3164', '\u2800', '\u2028\u2029']) {
      expect(cleanDeviceName(blank, 'windows')).toBe('Windows PC');
      expect(cleanDeviceName(blank, 'macos')).toBe('Mac');
    }
    // Counted in whole characters, as PostgreSQL counts them.
    expect(cleanDeviceName('🎮'.repeat(150), 'macos')).toBe('🎮'.repeat(100));
    expect(cleanDeviceName(`${'x'.repeat(99)} yz`, 'macos')).toBe('x'.repeat(99));
  });
});
