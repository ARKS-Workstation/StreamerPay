import { describe, expect, it } from 'vitest';

import { auditDiff, stableJson } from './lib/audit-diff';

describe('the audit diff (design 7.2, plan 14.2)', () => {
  it('prints JSON with sorted keys, so key order never shows as a change', () => {
    expect(stableJson({ b: 1, a: { d: 2, c: [3, { f: 4, e: 5 }] } })).toBe(
      stableJson({ a: { c: [3, { e: 5, f: 4 }], d: 2 }, b: 1 }),
    );
    expect(stableJson(null)).toBe('');
  });

  it('keeps what stayed, and marks what was removed and added', () => {
    expect(
      auditDiff({ isOn: true, name: 'lead_waves' }, { isOn: false, name: 'lead_waves' }),
    ).toEqual([
      { kind: 'same', text: '{' },
      { kind: 'removed', text: '  "isOn": true,' },
      { kind: 'added', text: '  "isOn": false,' },
      { kind: 'same', text: '  "name": "lead_waves"' },
      { kind: 'same', text: '}' },
    ]);
  });

  it('shows a creation as all added and a removal as all removed', () => {
    expect(auditDiff(null, { a: 1 }).every((line) => line.kind === 'added')).toBe(true);
    expect(auditDiff({ a: 1 }, undefined).every((line) => line.kind === 'removed')).toBe(true);
    expect(auditDiff(null, null)).toEqual([]);
  });
});
