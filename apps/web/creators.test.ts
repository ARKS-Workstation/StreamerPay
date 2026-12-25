import {
  createSessionStore,
  creatorCases,
  creatorCounts,
  creatorNotices,
  getCreator,
  issueConsoleInvite,
  markMessageSending,
  migrate,
  type CreatorStanding,
  type RateLimiter,
  type TransactionalQueue,
} from '@sp/db';
import { caseStep, letterText, type AccountCase } from '@sp/domain';
import { noticeDay, WITHHELD } from '@sp/emails';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  caseTitle,
  caseWords,
  closureWords,
  deliveryWords,
  invitedWords,
  payoutWords,
  referralWords,
} from './chrome/creator-copy';
import { filledNotice, WORDS_MAX, WORDS_MISSING, WORDS_SLOT } from './chrome/notice-words';
import { accountActions, signInNotices, type ActionView } from './lib/creator-actions';
import { creatorChangeRoute } from './lib/creator-changes';
import { findCreatorsRoute } from './lib/creators';

const ORIGIN = 'https://streamerpay.example';
/** Wednesday, 3 March 2027. */
const NOW = new Date('2027-03-03T09:00:00Z');
const later = (days: number) => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000);
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const queue: TransactionalQueue = { send: async () => 'job' };

/** The console's creators (plan 14.2), on a real database as the app's role. */
describe('the console’s creators', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let founderCookie = '';
  let now = NOW;
  let n = 0;
  let creatorId = '';

  const cookieOf = async (userId: string, method: 'passkey' | 'twitch') =>
    `__Host-sp_session=${(await createSessionStore(app).signIn({ userId, method })).token}`;
  const deps = () => ({
    sql: app,
    sessions: createSessionStore(app),
    limiter: allowAll,
    origin: ORIGIN,
    env: { TRUSTED_PROXY_HEADER: undefined },
    clock: () => now,
  });
  const request = (body: unknown, cookie: string) =>
    new Request(`${ORIGIN}/console/api/creators`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify(body),
    });
  /** Asks for a change: 200, or the status and the code of the refusal. */
  const change = async (
    name: string,
    body: unknown,
    { id = creatorId, cookie = founderCookie } = {},
  ) => {
    const route = creatorChangeRoute(() => ({ ...deps(), queue: async () => queue }));
    const response = await route(request(body, cookie), id, name);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { error } = (await response.json()) as { error?: { code: string; message: string } };
    return error ? [response.status, error.code] : response.status;
  };

  /** Somebody who streams on Twitch and has agreed to the terms; `email` of their account. */
  const seed = async (handle: string): Promise<{ creatorId: string; userId: string }> => {
    const email = `${handle}@example.com`;
    const [one] = await db.sql<{ creatorId: string; userId: string }[]>`
      WITH person AS (
        INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
      ), agreed AS (
        INSERT INTO terms_acceptances (user_id, document, version, accepted_at)
        SELECT id, 'creator', '2026-12', ${NOW} FROM person
      ), known AS (
        INSERT INTO oauth_identities (user_id, provider, provider_subject)
        SELECT id, 'twitch', ${`sub_${handle}`} FROM person
      )
      INSERT INTO creators (user_id, handle) SELECT id, ${handle} FROM person
      RETURNING id AS "creatorId", user_id AS "userId"
    `;
    if (!one) throw new Error('nobody was made');
    await db.sql`
      INSERT INTO creator_codes (code, creator_id, is_primary)
      VALUES (${handle.toUpperCase()}, ${one.creatorId}, true)
    `;
    return one;
  };

  /** Sends what waits to go out to them. */
  const mailGoes = async () => {
    const waiting = await db.sql<{ id: string }[]>`
      SELECT id FROM messages WHERE creator_id = ${creatorId} AND sent_at IS NULL
        AND cancelled_at IS NULL ORDER BY id
    `;
    for (const { id } of waiting) await app.begin((tx) => markMessageSending(tx, id, now));
  };
  const profile = async () => {
    const creator = await getCreator(app, creatorId, now);
    if (!creator) throw new Error('nobody');
    return creator;
  };
  /** What a founder can do now, as the page offers it. */
  const offered = async () =>
    accountActions(await profile(), await creatorCases(app, creatorId), { now, origin: ORIGIN });
  const everything = async () => {
    const { account, cases, emails, signIn } = await offered();
    return [...Object.values(cases).flat(), ...account, ...emails, ...signIn];
  };
  const labels = async () => (await everything()).map(({ label }) => label);

  /**
   * Presses a button of the page and answers what its dialog asks, as the dialog does. Whatever the
   * dialog said that they would read has to be what they were told.
   */
  const press = async (
    label: string,
    { pick, words = '', kept = false }: { pick?: string; words?: string; kept?: boolean } = {},
  ) => {
    const action = (await everything()).find((one) => one.label === label);
    if (!action) throw new Error(`nothing offers “${label}”: ${(await labels()).join(', ')}`);
    const { choice } = action;
    const option = choice?.options.find(({ value }) => value === pick);
    expect({ label, picks: option !== undefined }).toEqual({ label, picks: choice !== null });
    const before = await creatorNotices(app, creatorId, now);
    const status = await change(action.change, {
      ...action.body,
      ...(choice ? { [choice.field]: pick } : {}),
      ...(action.words ? { [action.words.field]: words || null } : {}),
      ...(action.words?.withheld ? { withheld: kept } : {}),
      ...(action.reason ? { reason: 'They wrote to us' } : {}),
    });
    expect({ label, status }).toEqual({ label, status: 200 });
    const after = await creatorNotices(app, creatorId, now);
    const told = after.filter(({ id }) => !before.some((old) => old.id === id));
    const shown = option?.notice ?? action.notice;
    const written = kept ? (action.words?.withheld ?? '') : letterText(words);
    expect(told.map(({ subject, body }) => ({ subject, body }))).toEqual(
      shown ? [{ subject: shown.subject, body: filledNotice(shown.body, written, null) }] : [],
    );
    return told[0]?.body ?? '';
  };

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const { userId } = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    founderCookie = await cookieOf(userId, 'passkey');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(async () => {
    now = NOW;
    n += 1;
    ({ creatorId } = await seed(`maya_${n}`));
  });

  it('change for founders only, with a passkey', async () => {
    const { userId } = await seed(`viewer_${n}`);
    for (const cookie of ['', await cookieOf(userId, 'twitch')]) {
      expect(await change('add-note', { body: 'Hello' }, { cookie })).toEqual([
        401,
        'unauthorized',
      ]);
    }
    expect(await change('add-note', { body: 'Hello' })).toBe(200);
  });

  it('know no other change and no other creator', async () => {
    for (const name of ['refund', 'constructor', 'toString', '__proto__', '']) {
      expect({ name, was: await change(name, {}) }).toEqual({ name, was: [404, 'not_found'] });
    }
    for (const id of ['nobody', '00000000-0000-7000-8000-000000000000']) {
      expect(await change('warn', { problem: 'Say more.' }, { id })).toEqual([404, 'not_found']);
    }
  });

  it('take nothing that the page would not send', async () => {
    const id = '00000000-0000-7000-8000-000000000000';
    const suspend = { caseId: null, why: 'fraud', facts: 'Bots.', withheld: false };
    const wrong: [string, unknown][] = [
      ['warn', { problem: ' \n\u200b ' }],
      ['warn', { problem: 'a'.repeat(WORDS_MAX + 1) }],
      ['warn', { problem: 'Late.', creatorId: id }],
      ['settle-warning', { caseId: id, outcome: 'closed' }],
      ['suspend', { ...suspend, why: 'bored' }],
      ['suspend', { ...suspend, facts: '' }],
      ['suspend', { ...suspend, withheld: undefined }],
      ['extend-review', { caseId: id, waitsFor: 'nobody', details: 'Later.' }],
      ['finish-review', { caseId: id, finding: 'It was them.' }],
      ['reinstate', { caseId: id, why: 'sorry' }],
      ['announce-closing', { caseId: null, why: 'serious_case', facts: null }],
      ['close', { caseId: null, facts: null }],
      ['close-as-asked', { reason: '' }],
      ['close-as-asked', { reason: 'Two\nlines' }],
      ['let-return', {}],
      ['pause-emails', { reason: ' ' }],
      ['sign-out', { reason: 'a'.repeat(501) }],
      ['change-sign-in', { email: null, forget: 'yes', reason: 'Asked.' }],
      ['close-second', { second: 7, reason: 'Asked.' }],
      ['add-note', { body: '' }],
      ['delete-note', { noteId: 'first' }],
    ];
    for (const [name, body] of wrong) {
      expect({ name, body, was: await change(name, body) }).toEqual({
        ...{ name, body },
        was: [400, 'invalid_request'],
      });
    }
    expect(await creatorNotices(app, creatorId, now)).toEqual([]);
  });

  it('ask somebody to fix something, who reads what the dialog showed', async () => {
    const problem =
      'Your last three videos don’t say “ad”.\r\n\r\n\r\nPut it in their titles: $& $1.';
    const told = await press('Ask them to fix something', { words: problem });
    expect(told).toContain(
      'Your last three videos don’t say “ad”.\n\nPut it in their titles: $& $1.',
    );
    expect(told).toContain('until Mar 17, 2027');
    expect(await labels()).toEqual([
      ...['Mark as fixed', 'Take it back', 'Ask them to fix something', 'Suspend the account'],
      ...['Announce that it closes', 'Close it because they asked'],
      ...['Pause emails for 30 days', 'Sign out everywhere'],
    ]);
    await press('Mark as fixed');
    await press('Ask them to fix something', { words: 'The same again.' });
    await press('Take it back');
    expect((await creatorCases(app, creatorId)).map(({ ended }) => ended?.outcome)).toEqual([
      ...['dropped', 'fixed'],
    ]);
  });

  it('suspend for what was not fixed in 14 days, and close 30 days after saying so', async () => {
    expect(
      await change('suspend', { caseId: null, why: 'not_fixed', facts: 'Late.', withheld: false }),
    ).toEqual([409, 'not_warned']);
    await press('Ask them to fix something', { words: 'Say “ad”.' });
    const [warned] = await creatorCases(app, creatorId);
    const early = { caseId: warned?.id, why: 'not_fixed', facts: 'Late.', withheld: false };
    expect(await change('suspend', early)).toEqual([409, 'too_early']);
    await mailGoes();
    now = later(15);
    const inCase = async () => Object.values((await offered()).cases).flat();
    expect((await inCase()).map(({ label }) => label)).toEqual([
      ...['Mark as fixed', 'Take it back', 'Suspend the account'],
    ]);
    // The account's own button is about something else: they did not settle this one.
    await press('Suspend the account', { words: 'The videos still don’t say it.' });
    expect((await profile()).standing).toBe('suspended');
    expect((await inCase()).map(({ label }) => label)).toEqual([
      ...['Say what we wait for', 'Finish the review', 'End the suspension'],
      'Announce that it closes',
    ]);
    const closing = await press('Announce that it closes', { words: '' });
    expect(closing).toContain('If you fix it before that day, your account stays open.');
    expect((await inCase()).map(({ label }) => label)).toEqual([
      ...['Call it off', 'End the suspension'],
    ]);
    expect(await change('close', { caseId: warned?.id, facts: null })).toEqual([409, 'too_early']);
    await press('Call it off');
    now = later(16);
    await press('Announce that it closes', { words: 'Three new ones came since.' });
    await mailGoes();
    now = later(46);
    expect((await inCase()).map(({ label }) => label)).toEqual([
      ...['Close the account', 'Call it off', 'End the suspension'],
    ]);
    const closed = await press('Close the account', { words: 'Nothing changed.' });
    expect(closed).toContain('Nothing changed.');
    expect(await labels()).toEqual(['Let them come back']);
    await press('Let them come back');
    expect(await labels()).toEqual([]);
  });

  it('keep a review’s days, and say what it waits for or found', async () => {
    const facts = 'Twelve orders with one card.';
    // They read that details are kept back, and not which.
    const told = await press('Suspend the account', { pick: 'fraud', words: facts, kept: true });
    expect(told).toContain(WITHHELD);
    expect(told).not.toContain(facts);
    const wait = async (pick: string) =>
      press('Say what we wait for', { pick, words: 'The answer about the card.' });
    now = later(29);
    expect(await wait('streamer')).toContain('By May 1, 2027 we finish it');
    now = later(181);
    const views = await everything();
    const waits = views.find(({ change: name }) => name === 'extend-review');
    expect(waits?.choice?.options.map(({ value }) => value)).toEqual([
      ...['card_processor', 'authority'],
    ]);
    const [one] = await creatorCases(app, creatorId);
    const late = { caseId: one?.id, waitsFor: 'bank', details: 'The bank.' };
    expect(await change('extend-review', late)).toEqual([409, 'too_late']);
    await wait('authority');
    const found = 'It was one person with twelve cards.';
    expect(await press('Finish the review', { words: found, kept: true })).not.toContain(found);
    expect((await creatorCases(app, creatorId))[0]?.suspension?.finding).toBe(found);
    expect(await labels()).toContain('Close the account');
    const closed = await press('Close the account', { words: 'We told you why.' });
    expect(closed).toContain('Our review confirmed the serious case');
  });

  it('take a parent’s agreement without a word of it to anybody', async () => {
    await press('Suspend the account', { pick: 'age', words: 'They wrote that they are 14.' });
    const told = await press('A parent agreed', { words: 'Their mother, by post on March 2.' });
    expect(told).not.toContain('mother');
    expect(told).not.toContain(WITHHELD);
    const [one] = await creatorCases(app, creatorId);
    expect(one?.suspension?.finding).toBe('Their mother, by post on March 2.');
    expect(await labels()).not.toContain('A parent agreed');
    now = later(800);
    await press('End the suspension', { pick: 'old_enough' });
    expect((await profile()).standing).toBe('open');
  });

  it('close and pause for somebody who asked, sign them out, and go on', async () => {
    await press('Pause emails for 30 days');
    expect((await profile()).pausedUntil).toEqual(later(30));
    await press('Start emails again');
    expect((await profile()).pausedUntil).toBeNull();
    await press('Sign out everywhere');
    await press('Announce that it closes', { pick: 'bank', words: '' });
    expect(await labels()).not.toContain('Announce that it closes');
    const closed = await press('Close it because they asked');
    expect(closed).toContain('You asked us to close your creator account');
    expect(await labels()).toEqual([]);
    expect(await change('let-return', { reason: 'Asked.' })).toEqual([409, 'no_change']);
    expect(await change('warn', { problem: 'Say more.' })).toEqual([409, 'closed']);
  });

  it('offer a second suspension for what somebody fixed once and did again', async () => {
    await press('Ask them to fix something', { words: 'Say “ad”.' });
    await press('Mark as fixed');
    await press('Suspend the account', { pick: 'not_fixed', words: 'It came back.' });
    expect((await profile()).standing).toBe('suspended');
  });

  describe('for somebody who cannot get at their account', () => {
    const asked = { reason: 'They showed us the channel' };
    const read = async () => {
      const [last] = await creatorNotices(app, creatorId, now);
      return last && { subject: last.subject, body: last.body };
    };

    it('change the address, or take the old accounts off, with the notice that it showed', async () => {
      const notices = signInNotices(await profile(), { now, origin: ORIGIN });
      const email = `new_${n}@example.com`;
      expect(await change('change-sign-in', { email: ` ${email} `, forget: false, ...asked })).toBe(
        200,
      );
      expect(await read()).toEqual({ ...notices.address, kind: undefined });
      expect((await profile()).email).toBe(email);
      now = later(1);
      expect(await change('change-sign-in', { email: '', forget: true, ...asked })).toBe(200);
      expect(await read()).toEqual({ ...notices.accounts, kind: undefined });
      expect(await profile()).toMatchObject({ email, signIns: [] });
      expect(await change('change-sign-in', { email, forget: true, ...asked })).toEqual([
        ...[409, 'no_change'],
      ]);
    });

    it('refuse an address that is none, or that somebody else has', async () => {
      const try_ = (email: string) => change('change-sign-in', { email, forget: false, ...asked });
      await seed(`taken_${n}`);
      expect(await try_('not an address')).toEqual([422, 'bad_email']);
      expect(await try_(`taken_${n}@example.com`)).toEqual([409, 'address_taken']);
    });

    it('close their second account by its page, with both notices', async () => {
      const second = await seed(`second_${n}`);
      const notices = signInNotices(await profile(), { now, origin: ORIGIN }).second;
      const close = (page: string) => change('close-second', { second: page, ...asked });
      expect(await close(`nobody_${n}`)).toEqual([404, 'no_page']);
      expect(await close(`maya_${n}`)).toEqual([409, 'no_change']);
      expect(await close(`${ORIGIN}/c/Second_${n}?s=panel`)).toBe(200);
      const [closed] = await creatorNotices(app, second.creatorId, now);
      for (const [told, shown] of [
        [await read(), notices.stays],
        [closed, notices.closes],
      ] as const) {
        expect(told?.subject).toBe(shown.subject);
        expect(told?.body).toBe(filledNotice(shown.body, `second_${n}`, null));
      }
    });
  });

  it('leave nothing that was written, and no address, in the audit log', async () => {
    const words = 'He said his name is Quill Marrow.';
    await press('Ask them to fix something', { words });
    await press('Mark as fixed');
    await press('Suspend the account', { pick: 'fraud', words });
    await press('Finish the review', { words });
    const [one] = await creatorCases(app, creatorId);
    await change('add-note', { body: words });
    await change('change-sign-in', {
      ...{ email: `quill_${n}@example.com`, forget: true, reason: 'Proved it' },
    });
    await press('Close the account', { words });
    const log = await db.sql<{ actor: string }[]>`
      SELECT * FROM audit_log WHERE entity = ${`creator:${creatorId}`} ORDER BY id
    `;
    expect(
      log.map((row) => ({ ...row }) as Record<string, unknown>).map((row) => row.action),
    ).toEqual([
      ...['creator.warn', 'creator.warning_end', 'creator.suspend', 'creator.review_end'],
      ...['creator.note_add', 'creator.sign_in_change', 'creator.close'],
    ]);
    expect(JSON.stringify(log)).not.toMatch(/quill|marrow|@example/i);
    expect(one?.suspension?.facts).toBe(words);
  });

  it('find a creator by page, code or address, for founders only and never in a link', async () => {
    const ask = async (find: string, cookie = founderCookie) => {
      const response = await findCreatorsRoute(() => ({
        ...deps(),
        dates: () => Promise.resolve({ locale: 'en-GB', timeZone: 'Europe/Stockholm' }),
      }))(request({ find }, cookie));
      return {
        status: response.status,
        body: (await response.json()) as { creators: { handle: string }[]; more: boolean },
      };
    };
    expect((await ask('maya', '')).status).toBe(401);
    await db.sql`
      INSERT INTO channels (creator_id, platform, platform_channel_id, login, display_name,
                            verified_via, verified_at)
      VALUES (${creatorId}, 'twitch', ${`9${n}`}, ${`mayalive${n}`}, 'Maya Live', 'oauth', ${NOW})
    `;
    await db.sql`UPDATE creators SET created_at = ${NOW} WHERE id = ${creatorId}`;
    const { body } = await ask(`mayalive${n}`);
    expect(body).toEqual({
      more: false,
      creators: [
        {
          ...{ id: creatorId, name: 'Maya Live', handle: `maya_${n}`, code: `MAYA_${n}` },
          ...{ channels: 'Twitch', tier: 'Limited', standing: 'open', standingLabel: 'Open' },
          ...{ standingTone: 'success', openCases: 0, joined: '3 Mar 2027, 10:00' },
        },
      ],
    });
    expect((await ask(`maya_${n}@example.com`)).body.creators[0]?.handle).toBe(`maya_${n}`);
    for (let i = 0; i < 21; i += 1) await seed(`crowd_${n}_${i}`);
    const crowd = (await ask(`crowd_${n}`)).body;
    expect([crowd.creators.length, crowd.more]).toEqual([20, true]);
    const counts = await creatorCounts(app);
    expect(counts.filter(({ standing }) => standing === 'open').length).toBeGreaterThan(0);
  });
});

describe('a notice before it goes out', () => {
  const body = `First.\n\n${WORDS_SLOT}\n\nLast.`;

  it('has the founder’s words as they are typed, or says that they are missing', () => {
    expect(filledNotice(body, 'One $& two.', null)).toBe('First.\n\nOne $& two.\n\nLast.');
    expect(filledNotice(body, '', WORDS_MISSING)).toBe('First.\n\n…\n\nLast.');
    expect(filledNotice(body, '', null)).toBe('First.\n\nLast.');
    expect(filledNotice(`What we need: ${WORDS_SLOT}`, 'A letter.', null)).toBe(
      'What we need: A letter.',
    );
  });
});

describe('an account in words', () => {
  const date = noticeDay;
  const sent = { createdAt: NOW, emailedAt: NOW, undelivered: false, shownAt: null };
  const waiting = { ...sent, emailedAt: null };
  const suspension: NonNullable<AccountCase['suspension']> = {
    ...{ at: NOW, reason: 'fraud', facts: 'Bots.', withheld: false, waits: null },
    ...{ reviewedAt: null, finding: null },
  };
  const one = (parts: Partial<AccountCase>) => ({
    ...{ id: 'case', creatorId: 'maya', suspendedBy: null },
    ...{
      openedAt: NOW,
      warning: null,
      suspension: null,
      closing: null,
      lookedAt: NOW,
      ended: null,
    },
    ...parts,
  });
  const says = (parts: Partial<AccountCase>, at = NOW, standing: CreatorStanding = 'open') => {
    const about = one(parts);
    const { label, says: words } = caseWords(about, caseStep(about, at), {
      ...{ date, now: at, standing },
    });
    return [caseTitle(about), label, words];
  };
  const warning = { problem: 'Say “ad”.', delivery: sent };

  it('says what a case waits for, and by when', () => {
    expect(says({ warning: { ...warning, delivery: waiting } })).toEqual([
      ...['Something to fix', 'Time to fix it'],
      'Our notice hasn’t reached them yet. They get 14 days from when it does.',
    ]);
    expect(says({ warning })[2]).toBe('They have until Mar 17, 2027 to fix it.');
    expect(says({ warning }, later(15))).toEqual([
      ...['Something to fix', 'Their time is over'],
      'They had until Mar 17, 2027. If they didn’t fix it, you can suspend the account.',
    ]);
    expect(says({ warning }, later(15), 'suspended')[2]).toContain('for something else already');
    expect(says({ suspension })).toEqual([
      ...['Suspended: Fraud or another serious case', 'Under review'],
      'We finish the review by Apr 2, 2027, or tell them what we wait for.',
    ]);
    const waits = { for: 'bank', toldAt: later(20) } as const;
    expect(says({ suspension: { ...suspension, waits } }, later(21))[2]).toBe(
      'We wait for a bank, and told them so on Mar 23, 2027. We finish the review by Apr 22, 2027, or tell them what we wait for.',
    );
    expect(says({ suspension }, later(31), 'closed')).toEqual([
      ...['Suspended: Fraud or another serious case', 'Overdue'],
      'We promised to finish the review, or to write to them, by Apr 2, 2027. The account is closed, so this decides about their money.',
    ]);
    const law = { for: 'authority', toldAt: later(175) } as const;
    expect(says({ suspension: { ...suspension, waits: law } }, later(181))[2]).toContain(
      '180 days are over.',
    );
    expect(says({ suspension: { ...suspension, reason: 'age' } })[2]).toContain(
      'until a parent or guardian agrees in writing',
    );
    expect(says({ suspension: { ...suspension, reviewedAt: later(3) } })).toEqual([
      ...['Suspended: Fraud or another serious case', 'Confirmed'],
      'The review confirmed it on Mar 6, 2027. Their payouts go on, and the account stays suspended.',
    ]);
    const closing = { reason: 'bank', delivery: sent } as const;
    expect(says({ closing })).toEqual([
      ...['Closing: Our bank no longer lets us keep it open', 'Closing'],
      'They know that the account closes on Apr 2, 2027. It doesn’t close by itself: on that day the queue asks us.',
    ]);
    expect(says({ closing: { ...closing, delivery: waiting } })[2]).toContain('30 days start when');
    expect(says({ closing }, later(30))[2]).toBe(
      'The day that we gave them came on Apr 2, 2027. Close the account, or call it off.',
    );
    for (const [outcome, words] of [
      ['fixed', 'They fixed it on Mar 4, 2027.'],
      ['dropped', 'We took it back on Mar 4, 2027.'],
      ['lifted', 'The suspension ended on Mar 4, 2027.'],
      ['closed', 'The account was closed on Mar 4, 2027.'],
    ] as const) {
      expect(says({ warning, ended: { at: later(1), outcome } })[2]).toBe(words);
    }
  });

  it('says what holds their payouts, who invited them and whom they invited', () => {
    expect(payoutWords([], date)).toBe('They go out as usual');
    expect(
      payoutWords(
        [
          { reason: 'suspension', since: NOW },
          { reason: 'bank_change', since: later(1) },
        ],
        date,
      ),
    ).toBe(
      'On hold: the account is suspended (since Mar 3, 2027); they changed their bank details (since Mar 4, 2027)',
    );
    const by = { id: 'alex', handle: 'alex', name: 'Alex' };
    const referral = {
      ...{ by, since: NOW, corrected: false },
      ...{ voided: false, ended: false, counts: true },
    };
    expect(referralWords(referral)).toBe('It counts.');
    expect(referralWords({ ...referral, counts: false })).toContain('once both have agreed');
    expect(referralWords({ ...referral, ended: true, counts: false })).toContain('is closed');
    expect(referralWords({ ...referral, voided: true, counts: false, corrected: true })).toBe(
      'Void: a founder found that they are one person. A founder corrected it.',
    );
    expect(
      [
        ...[{ joined: 0, active: 0 }],
        ...[{ joined: 1, active: 0 }],
        ...[{ joined: 2, active: 2 }],
        ...[{ joined: 3, active: 1 }],
      ].map(invitedWords),
    ).toEqual([
      ...['Nobody yet', '1 streamer, not active yet', '2 streamers, active'],
      '3 streamers, 1 of them active',
    ]);
  });

  it('says who closed an account, and who may open it again', () => {
    const closure = (cause: Parameters<typeof closureWords>[0]['cause'], mayReturn = false) =>
      closureWords({ at: NOW, cause, mayReturn })(date);
    expect(closure('asked')).toBe(
      'They closed it, or asked us to, on Mar 3, 2027. They can come back: they sign in, and agree to the terms again.',
    );
    expect(closure('unfinished')).toContain('They never finished signing up, on Mar 3, 2027.');
    expect(closure('serious_case')).toBe(
      'We closed it. A review confirmed a serious case, on Mar 3, 2027. They can’t come back unless one of us lets them.',
    );
    expect(closure('bank', true)).toContain('They can come back');
  });

  it('says whether a notice reached them', () => {
    const notice = { emailedAt: null, undelivered: false, shownAt: null, readAt: null };
    expect(deliveryWords(notice, date)).toBe(
      'No email has gone yet; not seen on their dashboard yet.',
    );
    expect(deliveryWords({ ...notice, emailedAt: NOW, shownAt: later(1) }, date)).toBe(
      'Emailed on Mar 3, 2027; shown on their dashboard on Mar 4, 2027.',
    );
    expect(
      deliveryWords({ ...notice, undelivered: true, shownAt: NOW, readAt: later(2) }, date),
    ).toBe('The email didn’t reach them; opened on their dashboard on Mar 5, 2027.');
  });
});

describe('the dialogs of an account', () => {
  const profile: Parameters<typeof accountActions>[0] = {
    handle: 'maya',
    standing: 'open',
    holds: [],
    closure: null,
    pausedUntil: null,
  };
  const reading = { now: NOW, origin: ORIGIN };
  const all = ({ account, cases, emails, signIn }: ReturnType<typeof accountActions>) => [
    ...[...account, ...Object.values(cases).flat(), ...emails, ...signIn],
  ];

  it('ask for a reason where nobody is told, or where a founder has to know that it was them', () => {
    const reasons = (view: ActionView[]) =>
      view.filter(({ reason }) => reason).map(({ change }) => change);
    expect(reasons(all(accountActions(profile, [], reading)))).toEqual([
      ...['close-as-asked', 'pause-emails', 'sign-out'],
    ]);
    for (const view of all(accountActions(profile, [], reading))) {
      const notices = view.choice?.options.map(({ notice }) => notice) ?? [view.notice];
      // Whoever is not told of a change is not left without a trace of why it was made.
      if (notices.includes(null)) expect(view.reason).not.toBeNull();
    }
  });
});
