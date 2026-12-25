import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  CODE_COOKIE_SECONDS,
  DEVICE_COOKIE_SECONDS,
  DISPUTE_HOLD,
  NOTICE_DAYS,
  SESSION_POLICIES,
  siteCompany,
  siteCompanyEnvironmentSchema,
  terms,
} from '@sp/config';
import {
  EMAIL_PAUSE_DAYS,
  newDeviceId,
  newSessionToken,
  NUDGE_WAIT_HOURS,
  readCreatorCode,
  readCreatorHandle,
  serializeCodeCookie,
  serializeDeviceCookie,
  serializeSessionCookie,
  serializeSignInCookie,
  textKit,
} from '@sp/domain';
import { BREACH_IS } from '@sp/emails';
import { formatMoney, TIME_ZONE_COOKIE } from '@sp/ui/format';
import { motionCookie } from '@sp/ui/motion-setting';
import { themeCookie } from '@sp/ui/theme';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { FOOTER_NAV } from './chrome/nav';
import {
  checkLegalTexts,
  LEGAL_NAMES,
  LEGAL_PLACES,
  legalText,
  legalTexts,
  POLICIES,
  slotValues,
} from './lib/legal';
import {
  curly,
  linkReferences,
  parseLegalDocument,
  type Block,
  type Inline,
} from './lib/legal-document';
import { notifyConsent } from './storefront/notify-me';

const head = (over: Record<string, string> = {}) =>
  [
    '---',
    ...Object.entries({
      document: 'sample',
      title: 'Sample Terms',
      version: "'1.0'",
      status: 'draft',
      updated: "'2027-01-10'",
      summary: 'What this is.',
      ...over,
    }).map(([name, value]) => `${name}: ${value}`),
    '---',
    '',
  ].join('\n');
const parse = (body: string, over: Record<string, string> = {}) =>
  parseLegalDocument('sample.md', `${head(over)}\n${body}\n`);

/** The words a reader sees, with slots by name. */
const plain = (parts: readonly Inline[]): string =>
  parts.map((p) => (p.kind === 'slot' ? `{${p.name}}` : p.text)).join('');

describe('reading a legal text (M1a.28)', () => {
  it('reads sections, clauses, lists, tables, slots and links, and leaves the questions out', () => {
    const document = parse(
      [
        '## 1. Who we are',
        '',
        '**1.1** We are {{company.legal_name}}. "You" means **you**.',
        '',
        '> [LAWYER] Is this right?',
        '',
        '**1.2** We keep:',
        '',
        '- (a) your email;',
        '- (b) your [settings](/settings).',
        '',
        '### Part A. Figures',
        '',
        '| What | How much |',
        '| ---- | -------- |',
        '| Fee  | $0.00    |',
        '',
        'See https://example.org/terms.',
        '',
        '> [OWNERS] Do you agree?',
      ].join('\n'),
    );
    expect(document).toMatchObject({
      document: 'sample',
      title: 'Sample Terms',
      version: '1.0',
      status: 'draft',
      updated: '2027-01-10',
      effective: null,
      slots: ['company.legal_name'],
      notes: [
        { for: 'lawyer', text: 'Is this right?', about: '1.1' },
        { for: 'owners', text: 'Do you agree?', about: '1.2' },
      ],
    });
    const [section] = document.sections;
    expect(section).toMatchObject({ id: 's1', number: '1', title: 'Who we are' });
    expect(section?.blocks.map((b) => b.kind)).toEqual([
      'clause',
      'clause',
      'list',
      'heading',
      'table',
      'paragraph',
    ]);
    const [first, , list, , table, last] = section?.blocks ?? [];
    expect(first).toMatchObject({ number: '1.1', id: 'c1-1' });
    expect(first?.kind === 'clause' && first.text).toEqual([
      { kind: 'text', text: 'We are ', strong: false },
      { kind: 'slot', name: 'company.legal_name', strong: false },
      { kind: 'text', text: '. “You” means ', strong: false },
      { kind: 'text', text: 'you', strong: true },
      { kind: 'text', text: '.', strong: false },
    ]);
    expect(list?.kind === 'list' && list.items.map((i) => [i.mark, plain(i.text)])).toEqual([
      ['(a)', 'your email;'],
      ['(b)', 'your settings.'],
    ]);
    expect(table?.kind === 'table' && table.rows.map((row) => row.map(plain))).toEqual([
      ['Fee', '$0.00'],
    ]);
    // The full stop after an address is not part of it.
    expect(last?.kind === 'paragraph' && last.text).toEqual([
      { kind: 'text', text: 'See ', strong: false },
      { kind: 'link', text: 'https://example.org/terms', href: 'https://example.org/terms' },
      { kind: 'text', text: '.', strong: false },
    ]);
  });

  it.each([
    ['## 2. Starts at two', 'section 2 comes after section 0'],
    ['## 1. One\n\n**2.1** Elsewhere.', 'clause 2.1 does not belong in section 1'],
    ['## 1. One\n\n**1.1** Once.\n\n**1.1** Twice.', 'two clauses are numbered 1.1'],
    ['# Title', 'a heading is ## or ###'],
    ['1. A numbered list', 'this kind of line is not used'],
    ['> A quote', 'a question starts with > [LAWYER] or > [OWNERS]'],
    ['## 1. One\n\n> [SEARCH] terms', 'a question starts with > [LAWYER] or > [OWNERS]'],
    ['A {{Slot}}.', 'not a slot'],
    ['An **open bold.', 'a ** is not closed'],
    ['Some `code`.', 'only bold, links and slots'],
    ['A <b>tag</b>.', 'only bold, links and slots'],
    ['A [link](http://example.org).', 'a link goes to a page of ours or an https address'],
    ['A [link](javascript:alert).', 'a link goes to a page of ours or an https address'],
    ['| A | B |\n| - | - |\n| 1 |', 'this row has 1 cells, the head 2'],
    ['| A | B |\n| 1 | 2 |', 'a table has a line of --- under its head'],
  ])('refuses %j, naming the line', (body, message) => {
    expect(() => parse(body)).toThrow(message);
    expect(() => parse(body)).toThrow(/^sample\.md:\d+: /);
  });

  it('refuses settings it cannot use', () => {
    expect(() => parse('', { status: 'ready' })).toThrow('status is draft or final');
    expect(() => parse('', { updated: '10 January' })).toThrow('a day is written 2027-01-31');
    // A day that there is not would start on another one.
    for (const effective of ['2027-02-29', '2027-02-31', '2027-13-01', '2027-1-31']) {
      expect(() => parse('', { effective })).toThrow('a day is written 2027-01-31');
    }
    for (const version of ["'1.0 (new)'", "'1.0: final'", "''", `'${'1'.repeat(51)}'`]) {
      expect(() => parse('', { version })).toThrow(
        /a version is letters, digits|needs the setting/,
      );
    }
    expect(() => parse('', { status: 'final' })).toThrow('needs the setting effective');
    expect(parse('', { status: 'final', effective: '2027-02-01' }).effective).toBe('2027-02-01');
    expect(parse('', { effective: '2028-02-29', version: '2.0-rc.1' })).toMatchObject({
      ...{ effective: '2028-02-29', version: '2.0-rc.1' },
    });
    expect(() => parseLegalDocument('sample.md', '## 1. No settings')).toThrow('starts with ---');
  });

  it('writes quotes and apostrophes as they are read', () => {
    expect(curly(`"Don't", she said ("it's 'fine'").`)).toBe('“Don’t”, she said (“it’s ‘fine’”).');
  });

  it('links a reference to its clause, here or in another text, and refuses one to nothing', () => {
    const other = parse('## 1. A\n\n**1.1** One.\n\n## 2. B', { title: 'Other Policy' });
    const link = (sentence: string) => {
      const main = parse(`## 1. A\n\n**1.1** ${sentence}\n\n**1.2** Two.`);
      const linked = linkReferences(
        { main, other },
        {
          main: { path: '/main', title: 'Sample Terms' },
          other: { path: '/other', title: 'Other Policy' },
        },
      ).main;
      const [clause] = linked.sections[0]?.blocks ?? [];
      const parts = clause?.kind === 'clause' ? clause.text : [];
      expect(plain(parts)).toBe(sentence);
      return parts.flatMap((p) => (p.kind === 'link' ? [[p.text, p.href]] : []));
    };
    expect(link('See clauses 1.1 (b) and 1.2, and section 1.')).toEqual([
      ['1.1', '#c1-1'],
      ['1.2', '#c1-2'],
      ['1', '#s1'],
    ]);
    expect(link('Section 2 of the Other Policy says so.')).toEqual([['2', '/other#s2']]);
    expect(link('The Other Policy (clause 1.1) says so.')).toEqual([['1.1', '/other#c1-1']]);
    expect(link('As in the Other Policy, section 1.')).toEqual([['1', '/other#s1']]);
    expect(link('Section 1 of these terms and section 2 of the Other Policy.')).toEqual([
      ['1', '#s1'],
      ['2', '/other#s2'],
    ]);
    expect(() => link('See clause 9.9.')).toThrow(
      '"clause 9.9" points at 9.9, which is not in main',
    );
    expect(() => link('See section 7 of the Other Policy.')).toThrow('which is not in other');
    expect(() => link('See section 1 of the Old Policy.')).toThrow('names a text there is none of');
  });
});

describe('the texts in content/legal (plan 9.1, 17.2)', () => {
  const company = siteCompany(
    siteCompanyEnvironmentSchema.parse({
      APP_ENV: 'test',
      COMPANY_LEGAL_NAME: 'StreamerPay Games AB',
      COMPANY_POSTAL_ADDRESS: 'Storgatan 1, 111 22 Stockholm, Sweden',
      COMPANY_CONTACT_EMAIL: 'hello@streamerpay.test',
    }),
  );

  it('all read, with every reference and slot leading somewhere', () => {
    const documents = legalTexts();
    expect(Object.keys(documents).sort()).toEqual([...LEGAL_NAMES].sort());
    expect(checkLegalTexts('production', company)).toEqual(
      LEGAL_NAMES.filter((name) => documents[name].status === 'draft'),
    );
    for (const name of POLICIES) {
      expect(documents[name].sections.length, name).toBeGreaterThan(5);
      expect(documents[name].summary.length, name).toBeLessThanOrEqual(220);
    }
  });

  it('show a blank for what the owners have not given yet, and never put one in a final text', () => {
    const fill = slotValues(null, company, 'https://streamerpay.test');
    expect(fill('company.legal_name')).toEqual({ kind: 'text', value: 'StreamerPay Games AB' });
    // Until it has its own address, privacy questions go to the contact address.
    expect(fill('company.privacy_email')).toEqual({
      kind: 'link',
      value: 'hello@streamerpay.test',
      href: 'mailto:hello@streamerpay.test',
    });
    expect(fill('company.vat_id')).toEqual({ kind: 'blank', label: 'VAT or tax number' });
    expect(fill('effective_date')).toEqual({ kind: 'blank', label: 'start date' });
    expect(slotValues('2027-02-01', company, 'x')('effective_date')).toEqual({
      kind: 'text',
      value: '1 February 2027',
    });
    expect(() => fill('company.owner')).toThrow('no slot is called company.owner');

    const documents = legalTexts();
    const final = {
      ...documents,
      buyer: { ...documents.buyer, status: 'final' as const, effective: '2027-02-01' },
    };
    expect(() => checkLegalTexts('production', company, final)).toThrow(
      /^buyer\.md is final but still needs: .*registration number/,
    );
    const everything = {
      ...company,
      country: 'Sweden',
      registrationNumber: '559000-0000',
      vatId: 'SE559000000001',
      governingLaw: 'Sweden',
      courts: 'the district court of Stockholm',
    };
    expect(checkLegalTexts('production', everything, final)).not.toContain('buyer');
  });

  /** The figures the Creator Terms list in one place (Schedule 2), by name. */
  const figures = () => {
    const schedule = legalText('creator').sections.find((s) => s.title.startsWith('Schedule 2'));
    const tables = (schedule?.blocks ?? []).filter(
      (b): b is Extract<Block, { kind: 'table' }> => b.kind === 'table',
    );
    return new Map(
      tables.flatMap((t) => t.rows.map((row) => [plain(row[0] ?? []), plain(row[1] ?? [])])),
    );
  };
  const percent = (bps: number) => `${bps / 100}%`;
  const dollars = (cents: number) => formatMoney(BigInt(cents));

  it('state the money and time terms exactly as the code runs them', () => {
    const [horror] = terms.games;
    const share = 'of each sale after sales tax and card fees';
    const expected: [figure: string, starts: string][] = [
      ['Your Commission', `${percent(terms.creator_bps)} ${share}`],
      ['Your Commission on a boosted sale', `${percent(terms.boost_creator_bps)} ${share}`],
      ['Number of boosted sales', `${terms.boost_sales}, each from a different Buyer`],
      ['Referral share', `${percent(terms.referral_bps)} ${share}`],
      ['StreamerPay’s share when nobody invited you', `${percent(terms.platform_bps)} ${share}`],
      ['Buyer’s discount with your Code', `${percent(terms.code_discount_bps)} off`],
      ['List price of the horror game', dollars(horror?.list_price_cents ?? 0)],
      ['Refund Window', `${horror?.refund_window_days} days`],
      [
        'Playtime limit for a change-of-mind refund',
        `Less than ${(horror?.refund_max_play_minutes ?? 0) / 60} hours`,
      ],
      ['First payout, minimum amount', dollars(terms.first_payout_min_cents)],
      ['First payout, age of the sales', `At least ${terms.first_payout_min_age_days} days`],
      ['First payout, number of Different Buyers', `At least ${terms.first_payout_min_buyers}`],
      ['Later payouts, minimum amount', dollars(terms.payout_min_cents)],
      ['Recap emails', `At most ${terms.recap_max_per_day} a day`],
      ['Tips from us', `At most 1 in any ${terms.nudge_min_gap_days} days`],
      ['Correcting a referral', `Within ${terms.referral_correction_days} days of sign-up`],
    ];
    const stated = figures();
    for (const [figure, starts] of expected) {
      expect(stated.get(figure), figure).toMatch(
        new RegExp(`^${starts.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
      );
    }
  });

  /** Every piece of text in a document's blocks, as a reader sees it. */
  const pieces = (blocks: readonly Block[]): string[] =>
    blocks.flatMap((b) => {
      if (b.kind === 'heading') return [plain(b.title)];
      if (b.kind === 'list') return b.items.map((item) => plain(item.text));
      if (b.kind === 'steps') return b.items.map(plain);
      if (b.kind === 'table') return [b.head, ...b.rows].flat().map(plain);
      return [plain(b.text)];
    });
  const readOnce = new Map<string, Block[]>();
  const blocksOf = (name: 'creator' | 'privacy' | 'eula' | 'buyer'): Block[] => {
    const blocks = readOnce.get(name) ?? legalText(name).sections.flatMap((s) => s.blocks);
    readOnce.set(name, blocks);
    return blocks;
  };
  /** All that one clause says, with the list and the table that belong to it. */
  const wholeClause = (name: 'creator' | 'privacy' | 'eula' | 'buyer', number: string): string => {
    const blocks = blocksOf(name);
    const start = blocks.findIndex((b) => b.kind === 'clause' && b.number === number);
    const next = blocks.findIndex((b, at) => at > start && b.kind === 'clause');
    return pieces(blocks.slice(start, next === -1 ? undefined : next)).join('\n');
  };

  it('state the periods of our notices, and when a tip goes, as the code runs them', () => {
    const {
      fix,
      bankChange,
      review,
      reviewLimit,
      objection,
      terms: change,
      lowerRate,
    } = NOTICE_DAYS;
    const { percent, days, atLeast } = DISPUTE_HOLD;
    const gap = terms.nudge_min_gap_days;
    const said: [text: 'creator' | 'privacy' | 'eula' | 'buyer', clause: string, words: string][] =
      [
        ['creator', '26.3', `at most one in any ${gap} days`],
        [
          'creator',
          '26.3',
          `while you are live, unless it has already waited ${NUDGE_WAIT_HOURS} hours`,
        ],
        [
          'privacy',
          '17.1',
          `1 every ${gap} days, and not while you are live unless it has waited ${NUDGE_WAIT_HOURS} hours`,
        ],
        ['privacy', '6.3', `in the ${terms.fast_signal_hours / 24} days after one of our emails`],
        ['privacy', '7.8', `in the ${terms.fast_signal_hours / 24} days after one of our emails`],
        ['creator', '26.4', `for ${EMAIL_PAUSE_DAYS} days with one click`],
        [
          'creator',
          '27.2',
          `More than ${percent}% of your sales in the last ${days} days were disputed, and at least ${atLeast} of them`,
        ],
        ['creator', '27.2', `After ${bankChange} days`],
        ['creator', '16.9', `they count ${bankChange} days after we sent that email`],
        ['creator', '16.9', `still on hold for ${bankChange} days if one of these is so`],
        ['creator', '16.9', `in the ${NOTICE_DAYS.bankWatch} days before`],
        ['creator', '27.5', `You get ${fix} days.`],
        ['creator', '27.12', `We finish it within ${review} days.`],
        ['creator', '27.12', `and again every ${review} days`],
        ['creator', '27.12', `After ${reviewLimit} days we decide in any case`],
        ['creator', '28.3', `We answer within ${objection} days`],
        [
          'creator',
          '29.2',
          `at least ${change} days before it starts, or at least ${lowerRate} days before for a lower rate`,
        ],
        ['creator', '29.5', `at least ${lowerRate} days before it starts`],
        [
          'creator',
          '36.10',
          `no more than ${terms.referral_correction_days} days since the invited streamer signed up`,
        ],
        ['creator', '36.21', `A person decides each match within ${review} days`],
        ['creator', '36.24', `give you ${NOTICE_DAYS.explain} days to explain`],
        [
          'creator',
          '30.10',
          `with at least ${NOTICE_DAYS.closing} days’ notice by email, if we stop`,
        ],
        [
          'creator',
          '30.10',
          `with at least ${NOTICE_DAYS.closing} days’ notice by email, if you are suspended`,
        ],
        ['creator', '34.8', `or ${NOTICE_DAYS.unread} days after we sent the email`],
        ['eula', '14.2', `You have at least ${NOTICE_DAYS.licence} days to put it right`],
        ['eula', '14.3', `We answer with our reasons within ${objection} days`],
        ['buyer', '18.5', `give you ${NOTICE_DAYS.licence} days to answer`],
        ['buyer', '18.6', `answers within ${objection} days`],
        ['privacy', '25.2', `at least ${change} days before it starts`],
        ['buyer', '24.4', `We tell you at least ${change} days before`],
        ['eula', '15.6', `We tell you at least ${change} days before that happens`],
      ];
    // The breaches that our notices about a licence name, each by its point and in the clause's words.
    const [, ...points] = wholeClause('eula', '14.1').split('\n');
    expect(points).toHaveLength(Object.keys(BREACH_IS).length);
    for (const { clause, is } of Object.values(BREACH_IS)) {
      const letter = /^14\.1 \(([a-e])\)$/.exec(clause)?.[1] ?? '';
      expect(points['abcde'.indexOf(letter)], clause).toContain(is);
    }
    for (const [text, number, words] of said) {
      expect(wholeClause(text, number), `${text} ${number}`).toContain(words);
    }
  });

  it('quote what the notify-me form says today', () => {
    const [clause] = legalText('privacy')
      .sections.flatMap((section) => section.blocks)
      .filter((block) => block.kind === 'clause' && block.number === '5.2');
    expect(clause?.kind === 'clause' && plain(clause.text)).toContain(
      `“${notifyConsent('the Game')}”`,
    );
  });

  it('never call the commission a share of the price, or promise an income', () => {
    for (const name of LEGAL_NAMES) {
      const text = JSON.stringify(legalText(name));
      expect(text, name).not.toMatch(/\d+% of the price/i);
      expect(text, name).not.toMatch(/passive income|guaranteed (?:income|earnings)|get rich/i);
    }
  });

  it('are at the addresses their files name, and `/terms` lists the ones the footer does not', () => {
    expect(new Set(LEGAL_NAMES.map((name) => LEGAL_PLACES[name].path)).size).toBe(
      LEGAL_NAMES.length,
    );
    expect([...POLICIES, 'disclosure', 'about', 'contact'].sort()).toEqual([...LEGAL_NAMES].sort());
    const footer = FOOTER_NAV.map((link) => link.href);
    for (const name of ['disclosure', 'about', 'contact'] as const) {
      expect(footer, name).toContain(LEGAL_PLACES[name].path);
    }
  });

  describe('on disclosure (plan 9.9, Creator Terms 19)', () => {
    const section = (number: string) =>
      legalText('creator').sections.find((s) => s.number === number)?.blocks ?? [];
    const guidelines = legalText('disclosure').sections;
    const fill = (reader?: { code: string; handle: string }) =>
      slotValues(null, company, 'https://streamerpay.example', reader);
    const line = (name: string, reader?: { code: string; handle: string }) => {
      const slot = fill(reader)(`line.${name}`);
      if (slot.kind !== 'paste') throw new Error(`${name} is no line to paste`);
      return slot;
    };

    it('the terms quote the very lines we give streamers to paste', () => {
      const clauses = pieces(section('19'));
      expect(clauses).toContain(`If you bought the Game: “${line('commission').value}”`);
      expect(clauses).toContain(`If you play a free copy: “${line('free').value}”`);
      expect(pieces(section('36')).join(' ')).toContain(`For example: “${line('invite').value}”`);
    });

    it('the guidelines ask for exactly what the terms ask for in each place', () => {
      const said = guidelines
        .flatMap((s) => pieces(s.blocks))
        .join(' ')
        .toLowerCase();
      const sentences = (text: string) => text.split(/(?<=\.) /).map((s) => s.replace(/\.$/, ''));
      const [table] = section('19').filter((b) => b.kind === 'table');
      const asked = (table?.rows ?? []).map(([where = [], what = []]) => ({
        where: plain(where),
        // The guidelines have the example that the clause in brackets points at.
        what: sentences(plain(what).replace(/ \(clause [\d.]+\)$/, '')),
      }));
      expect(asked.length).toBeGreaterThan(6);
      const clause = (number: string) =>
        section(number.split('.')[0] ?? '').flatMap((b) =>
          b.kind === 'clause' && b.number === number ? sentences(plain(b.text)) : [],
        );
      const rules = ['19.4', '19.5', '19.6'].map((n) => ({ where: n, what: clause(n) }));
      // How long someone has to add one that is missing.
      rules.push({ where: '27.5', what: clause('27.5').slice(-1) });
      for (const { where, what } of [...asked, ...rules]) {
        expect(what.length, where).toBeGreaterThan(0);
        for (const sentence of what) {
          // “Your Code” is a defined word in the terms only.
          expect(said, where).toContain(sentence.toLowerCase());
        }
      }
    });

    it('the guidelines’ lines are the text kit’s, with the reader’s own code in them', () => {
      const maya = { code: 'MAYA', handle: 'maya' };
      for (const freeCopy of [true, false]) {
        const kit = textKit({
          game: { slug: 'horror', title: 'Horror game' },
          code: 'MAYA',
          origin: 'https://streamerpay.example',
          preLaunch: false,
          cheaper: true,
          freeCopy,
        });
        expect(line(freeCopy ? 'free' : 'commission').value).toBe(kit.disclosure);
        expect(kit.title.endsWith(` | ${line('title', maya).value}`)).toBe(true);
      }
      expect(line('panel', maya).value).toContain('\nhttps://streamerpay.example/c/maya');
      expect(fill(maya)('line.note')).toMatchObject({ value: expect.stringMatching(/^Your code/) });

      // Someone we do not know puts their own code in. What stands there cannot be anyone's.
      for (const name of ['title', 'panel', 'chat', 'description']) {
        expect(line(name).value, name).toContain('YOUR-CODE');
      }
      expect(readCreatorCode('YOUR-CODE')).toBeNull();
      expect(line('panel').value).toContain('/c/your-code');
      expect(readCreatorHandle('your-code')).toBeNull();
      expect(fill()('line.note')).toMatchObject({ value: expect.stringMatching(/YOUR-CODE/) });
    });

    it('every line stands on the page once, and nothing on it is a slot without one', () => {
      const slots = legalText('disclosure').slots;
      expect([...slots].sort()).toEqual(
        ['chat', 'commission', 'description', 'free', 'invite', 'note', 'panel', 'title'].map(
          (name) => `line.${name}`,
        ),
      );
      const labels = slots.flatMap((name) => {
        const slot = fill()(name);
        return slot.kind === 'paste' ? [slot.label] : [];
      });
      expect(new Set(labels).size).toBe(7);
    });
  });

  describe('in the running app', () => {
    beforeAll(() => {
      vi.stubEnv('APP_ENV', 'test');
      vi.stubEnv('COMPANY_LEGAL_NAME', 'StreamerPay Games AB');
      vi.stubEnv('COMPANY_POSTAL_ADDRESS', 'Storgatan 1, 111 22 Stockholm, Sweden');
      vi.stubEnv('COMPANY_CONTACT_EMAIL', 'hello@streamerpay.test');
    });
    afterAll(() => {
      vi.unstubAllEnvs();
    });

    it('take the company and the site’s address from the settings', () => {
      const fill = slotValues(null);
      expect(fill('company.contact_email')).toMatchObject({ value: 'hello@streamerpay.test' });
      expect(fill('site.origin')).toEqual({
        kind: 'link',
        value: 'http://localhost:3000',
        href: '/',
      });
    });
  });
});

describe('the Cookie and Device Notice, beside the code (3.1, 4.1, 7.4)', () => {
  const ROOT = join(import.meta.dirname, '..', '..');
  /** Every source file that runs in a browser or answers one, without tests and what they use. */
  const sources = [
    ...['apps/web', 'apps/api/src', 'packages/ui', 'packages/overlay/src', 'packages/emails/src'],
    ...['packages/domain/src', 'packages/config/src', 'packages/api-contract/src'],
  ].flatMap(function files(folder): { file: string; text: string }[] {
    return readdirSync(join(ROOT, folder), { withFileTypes: true }).flatMap((entry) => {
      const file = `${folder}/${entry.name}`;
      if (entry.isDirectory()) {
        return /^(node_modules|\.next|\.turbo|dist|e2e|scripts|test-fixtures|test-results)$/.test(
          entry.name,
        )
          ? []
          : files(file);
      }
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)
        ? [{ file, text: readFileSync(join(ROOT, file), 'utf8') }]
        : [];
    });
  });
  const having = (what: RegExp) =>
    sources.filter(({ text }) => what.test(text)).map(({ file }) => file);

  /** Each cookie of the table in 3.1, with how long it lasts. */
  const listed = new Map(
    legalText('cookies')
      .sections.find(({ number }) => number === '3')
      ?.blocks.flatMap((b) => (b.kind === 'table' ? b.rows : []))
      .map((row) => [plain(row[0] ?? []), plain(row[4] ?? [])]),
  );

  it('lists every cookie that a page or an answer of ours sets, and no other', () => {
    const named = sources.flatMap(({ text }) => [
      ...[...text.matchAll(/COOKIE(?:_NAME)?\s*=\s*'([^']+)'/g)].map(([, name]) => name),
      // One that is written out where it is set.
      ...[...text.matchAll(/['"`]([\w-]+)=[^'"`\n]*;\s*(?:Path|Max-Age|SameSite)=/g)].map(
        ([, name]) => name,
      ),
    ]);
    expect([...new Set(named)].sort()).toEqual([...listed.keys()].sort());
    // Next.js can set them as well, and then none of these would name it.
    expect(having(/\bcookies(?:\(\)\))?\.set\(/)).toEqual([]);
    expect(having(/\bdocument\.cookie\s*=/)).toEqual(['apps/web/chrome/time-zone-cookie.tsx']);
  });

  it('says how long each of them lasts', () => {
    const [DAY, YEAR] = [86_400, 365 * 86_400];
    const words = (seconds: number) => {
      if (seconds === YEAR) return '1 year';
      return seconds < DAY ? `${seconds / 60} minutes` : `${seconds / DAY} days`;
    };
    const { idleSeconds, absoluteSeconds } = SESSION_POLICIES.twitch;
    const zone = sources.find(({ file }) => file.endsWith('/time-zone-cookie.tsx'))?.text ?? '';
    for (const cookie of [
      serializeSessionCookie(newSessionToken(), absoluteSeconds),
      serializeSignInCookie('n'.repeat(22)),
      serializeCodeCookie({ code: 'MAYA', source: 'typed', tag: null }, CODE_COOKIE_SECONDS),
      serializeDeviceCookie(newDeviceId(), DEVICE_COOKIE_SECONDS),
      ...[themeCookie('dark', true), motionCookie('reduce', true)],
      `${TIME_ZONE_COOKIE}=; ${/Max-Age=\d+/.exec(zone)?.[0]}`,
    ]) {
      const [name = ''] = cookie.split('=');
      const seconds = /Max-Age=(\d+)/.exec(cookie)?.[1];
      expect(listed.get(name), name).toContain(
        seconds ? words(Number(seconds)) : 'close your browser',
      );
    }
    expect(listed.get('__Host-sp_session')).toContain(`After ${words(idleSeconds)} without`);
    expect(SESSION_POLICIES.google).toEqual(SESSION_POLICIES.twitch);
    expect(SESSION_POLICIES.email_code).toEqual(SESSION_POLICIES.twitch);
  });

  it('names all that our pages keep in the browser’s storage: one question', () => {
    expect(
      having(/\b(?:localStorage|sessionStorage|indexedDB|serviceWorker|caches\.\w)|\.storage\b/),
    ).toEqual(['apps/web/help-ui/kept-text.ts']);
    // Nor in their place in its history, but for the overlay's key (7.4).
    expect(having(/history\.(?:push|replace)State\((?!null\b)/)).toEqual([
      'packages/overlay/src/page/main.ts',
    ]);
  });
});
