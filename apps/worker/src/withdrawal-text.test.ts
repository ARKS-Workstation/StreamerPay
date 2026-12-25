import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { receiptWithdrawal, withdrawalText } from './withdrawal-text';

const FILE = readFileSync(new URL('../../../content/legal/withdrawal.md', import.meta.url), 'utf8');
const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
  contactEmail: 'hello@streamerpay.example',
};
/** A text with one clause in each of the three sections, and one more line in the second. */
const small = (line = '') =>
  [
    '---',
    'document: withdrawal',
    "version: '2.0.0'",
    '---',
    '',
    '## 4. The receipt confirmation',
    '',
    '**4.1** You ticked a box.',
    '',
    '## 5. Information',
    '',
    '**5.1** Write to {{company.contact_email}}.',
    line,
    '',
    '## 6. In your library',
    '',
    '**6.1** Press the button.',
    '',
    '## 7. The form',
    '',
    '**7.1** Fill it in:',
    '',
    '- (a) Name: ....',
  ].join('\n');

describe('the withdrawal wording in a receipt (plan 6.1, content/legal/withdrawal.md 1.3)', () => {
  it('prints sections 4, 5 and 7 of the text the site shows, whole and in order', () => {
    const text = withdrawalText(company);
    const [, version] = /^version: '(.+)'$/m.exec(FILE) ?? [];
    expect(text.version).toBe(version);
    expect(text.sections.map(({ number, title }) => `${number}. ${title}`)).toEqual([
      '5. Information about your right to withdraw',
      '7. The withdrawal form',
    ]);
    // Every clause and every point of the file's three sections is there, and nothing of the others.
    const body = FILE.slice(FILE.indexOf('\n## 1.'));
    const marks = (number: string) => {
      const from = body.indexOf(`\n## ${number}. `);
      const next = body.indexOf('\n## ', from + 1);
      const lines = body.slice(from, next === -1 ? undefined : next);
      return [...lines.matchAll(/^(?:\*\*(\d+\.\d+)\*\*|- (\([a-z]\)))/gm)].map(
        ([, clause, point]) => clause ?? point,
      );
    };
    expect(marks('5').length).toBeGreaterThan(15);
    expect(text.confirmation.map(({ mark }) => mark)).toEqual(marks('4'));
    expect(text.sections.map(({ lines }) => lines.map(({ mark }) => mark))).toEqual([
      marks('5'),
      marks('7'),
    ]);
  });

  it('fills in who we are and where to write, and leaves no sign of the file behind', () => {
    const { confirmation, sections } = withdrawalText(company);
    const all = [...confirmation, ...sections.flatMap(({ lines }) => lines)];
    const said = all.map(({ text }) => text).join('\n');
    expect(said).toContain('write to hello@streamerpay.example.');
    expect(said).toContain('StreamerPay Games AB, Storgatan 1, 111 22 Stockholm, Sweden');
    expect(said).not.toMatch(/\{\{|\*\*|\bLAWYER\b/);
    expect(sections[1]?.lines.find(({ mark }) => mark === '(a)')).toEqual({
      mark: '(a)',
      text: 'Name of the Game: ....................',
      point: true,
    });
  });

  it('reads a small text of the same form, notes to the lawyer aside', () => {
    expect(withdrawalText(company, small('> [LAWYER] Is this enough?'))).toEqual({
      version: '2.0.0',
      confirmation: [{ mark: '4.1', text: 'You ticked a box.', point: false }],
      sections: [
        {
          number: '5',
          title: 'Information',
          lines: [{ mark: '5.1', text: 'Write to hello@streamerpay.example.', point: false }],
        },
        {
          number: '7',
          title: 'The form',
          lines: [
            { mark: '7.1', text: 'Fill it in:', point: false },
            { mark: '(a)', text: 'Name: ....', point: true },
          ],
        },
      ],
    });
  });

  it.each([
    ['a line without a number', 'Just some words.'],
    ['a table', '| Section | Text |'],
    ['a value we do not have', '**5.2** From {{effective_date}} on.'],
    ['a link', '**5.2** See [the policy](/refund-policy).'],
    ['emphasis', '**5.2** You *must* write.'],
  ])('refuses %s, before any receipt is sent', (_what, line) => {
    expect(() => withdrawalText(company, small(line))).toThrow(/a receipt cannot print/);
  });

  it('refuses a text without a version or without one of the sections', () => {
    expect(() => withdrawalText(company, small().replace("version: '2.0.0'", ''))).toThrow(
      /does not say its version/,
    );
    expect(() => withdrawalText(company, small().replace('## 7.', '## 8.'))).toThrow(
      /has no section 7/,
    );
  });

  it('goes to those who may withdraw, with the confirmation only for those who ticked the box', () => {
    const text = withdrawalText(company, small());
    const origin = 'https://streamerpay.example';
    const print = (mayWithdraw: boolean, agreed: boolean) =>
      receiptWithdrawal(text, origin, { mayWithdraw, agreed });
    expect(print(false, false)).toBeNull();
    expect(print(true, false)).toEqual({
      version: '2.0.0',
      url: 'https://streamerpay.example/terms/withdrawal',
      confirmation: [],
      sections: text.sections,
    });
    // Whoever ticked it is told so, wherever the tax says they live.
    expect(print(true, true)?.confirmation).toEqual(text.confirmation);
    expect(print(false, true)?.confirmation).toEqual(text.confirmation);
  });
});
