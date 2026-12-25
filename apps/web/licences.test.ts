import { randomUUID } from 'node:crypto';

import {
  createSessionStore,
  issueConsoleInvite,
  migrate,
  personLicences,
  storeReply,
  supportMail,
  type PersonLicence,
  type RateLimiter,
  type TransactionalQueue,
} from '@sp/db';
import { seedOrder, type OrderToSeed } from '@sp/db/fixtures';
import {
  generateKeyEntry,
  LICENCE_BREACHES,
  licenceEndsOn,
  letterText,
  mayPauseLicence,
  parseKeyring,
} from '@sp/domain';
import { BREACH_IS, noticeDay } from '@sp/emails';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { BREACHES, caseWords, licenceState, LICENCE_PROBLEMS } from './chrome/licence-copy';
import { filledNotice, WORDS_MAX } from './chrome/notice-words';
import { licenceActions, licenceChangeRoute, type LicenceAction } from './lib/licences';

const ORIGIN = 'https://streamerpay.example';
/** Wednesday, 3 March 2027. */
const NOW = new Date('2027-03-03T09:00:00Z');
const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const queue: TransactionalQueue = { send: async () => 'job' };

/** Ending a licence from somebody's page in the console (Game Licence 14), as the app's role. */
describe('a licence in the console', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  let app: postgres.Sql;
  let founderCookie = '';
  let now = NOW;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      ...{ prepare: false, max: 4, onnotice: () => undefined },
      connection: { options: '-c role=sp_app' },
    });
    const { userId } = await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: NOW });
    founderCookie = await cookieOf(userId, 'passkey');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(() => app.end({ timeout: 5 }));

  const cookieOf = async (userId: string, method: 'passkey' | 'twitch') =>
    `__Host-sp_session=${(await createSessionStore(app).signIn({ userId, method })).token}`;
  const deps = () => ({
    ...{ sql: app, sessions: createSessionStore(app), limiter: allowAll, origin: ORIGIN, sealing },
    ...{ env: { TRUSTED_PROXY_HEADER: undefined }, queue: async () => queue, clock: () => now },
    ourHosts: ['streamerpay.example'],
  });
  let people = 0;
  const buyer = async (order: OrderToSeed = {}) => {
    people += 1;
    const email = `player-${people}@example.com`;
    const seeded = await seedOrder(db.sql, { buyer: { email }, at: later(-5), ...order });
    return { ...seeded, email, userId: seeded.buyerUserId, copy: seeded.entitlementId ?? '' };
  };
  type Buyer = Awaited<ReturnType<typeof buyer>>;
  const licenceOf = async ({ userId }: Pick<Buyer, 'userId'>): Promise<PersonLicence> => {
    const [licence] = await personLicences(app, [userId]);
    if (!licence) throw new Error('no licence');
    return licence;
  };
  /** 200, or the status and the code of the refusal. */
  const change = async (
    id: string,
    name: string,
    body: unknown,
    { cookie = founderCookie } = {},
  ) => {
    const response = await licenceChangeRoute(deps)(
      new Request(`${ORIGIN}/console/api/licences`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
      id,
      name,
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const { error } = (await response.json()) as { error?: { code: string } };
    return error ? [response.status, error.code] : response.status;
  };
  const offered = async (who: Buyer) =>
    licenceActions(await licenceOf(who), { origin: ORIGIN, now });
  const labels = async (who: Buyer) => (await offered(who)).map(({ label }) => label);
  /** The body that the dialog of `action` posts. */
  const bodyOf = (
    action: LicenceAction,
    { pick, words = '', pause = false }: { pick?: string; words?: string; pause?: boolean } = {},
  ) => ({
    ...action.body,
    ...{ signature: 'Ada', reason: 'Seen on a forum' },
    ...(action.choice ? { [action.choice.field]: pick } : {}),
    ...(action.choice?.field === 'breach' ? { pause } : {}),
    ...(action.words ? { words: letterText(words) || null } : {}),
  });
  /** The email that went out to somebody last, as the send job reads it. */
  const lastMail = async ({ userId }: Buyer) => {
    const [message] = await db.sql<{ id: string }[]>`
      SELECT s.id FROM support_messages s JOIN support_threads t ON t.id = s.thread_id
      WHERE t.buyer_user_id = ${userId} AND s.author = 'founder'
      ORDER BY s.created_at DESC, s.id DESC LIMIT 1
    `;
    return supportMail(app, sealing, message?.id ?? '');
  };
  /**
   * Presses a button of the page and answers what its dialog asks. What the dialog said that they would
   * read has to be what they get, but for the number of a conversation that did not exist yet.
   */
  const press = async (
    who: Buyer,
    label: string,
    answers: { pick?: string; words?: string; pause?: boolean } = {},
  ) => {
    const action = (await offered(who)).find((one) => one.label === label);
    if (!action) throw new Error(`nothing offers “${label}”: ${(await labels(who)).join(', ')}`);
    const { id } = await licenceOf(who);
    const status = await change(id, action.change, bodyOf(action, answers));
    expect({ label, status }).toEqual({ label, status: 200 });
    const option = action.choice?.options.find(({ value }) => value === answers.pick);
    const shown = answers.pause ? option?.paused : (option?.notice ?? action.notice);
    const mail = await lastMail(who);
    expect({ signature: mail?.signature, notice: mail?.notice }).toEqual({
      ...{ signature: 'Ada', notice: true },
    });
    expect(mail?.text).toBe(filledNotice(shown?.body ?? '', letterText(answers.words ?? ''), null));
    const [reference] = /\(#[0-9A-Z]{6}\)$/.exec(mail?.subject ?? '') ?? [];
    expect(mail?.subject).toBe(shown?.subject.replace(/\(#······\)$/, () => reference ?? ''));
    return mail?.text ?? '';
  };
  const writes = async (who: Buyer, text: string) => {
    const { thread } = await licenceOf(who);
    await storeReply(
      app,
      { queue, sealing },
      {
        ...{ providerMessageId: `test:${randomUUID()}`, sender: who.email, senderCheck: 'pass' },
        words: {
          ...{ subject: `Re: (#${thread?.reference ?? ''})`, text, whole: false },
          ...{ attachments: 0, quotedFor: [] },
        },
        ...{ automatic: null, receivedAt: now },
      },
      { requestId: 'req-2', now },
    );
  };
  const words = async (who: Buyer) =>
    caseWords(await licenceOf(who), { day: noticeDay, now }) ?? '';

  it('from the first email to the end, with what they read shown before it goes', async () => {
    now = NOW;
    const who = await buyer();
    expect(licenceState(await licenceOf(who))).toEqual({ label: 'Active', tone: 'success' });
    expect(await words(who)).toBe('');
    expect(await labels(who)).toEqual(['End the licence', 'Give it up for them']);

    const text = await press(who, 'End the licence', {
      ...{ pick: 'copies', words: 'Your copy is on a file site.\r\n\r\nWe found it on Monday. ' },
    });
    const day = noticeDay(licenceEndsOn(NOW));
    expect(text).toContain('What we think happened: Your copy is on a file site.\n\nWe found it');
    expect(text).toContain(`the licence ends on ${day}`);
    expect(await words(who)).toBe(
      `We wrote to them on Mar 3, 2027 that it ends on ${day}. Until then they can put it right or tell us that we are wrong.`,
    );
    // Nothing ends before that day, and the page does not offer it.
    expect(await labels(who)).toEqual([
      'Keep the licence',
      'Pause the copy',
      'Give it up for them',
    ]);

    now = later(4);
    await press(who, 'Pause the copy', { words: 'It was uploaded again.' });
    expect(licenceState(await licenceOf(who))).toEqual({ label: 'Paused by us', tone: 'warning' });
    expect(await labels(who)).toEqual(['Keep the licence', 'Give it up for them']);

    await writes(who, 'That was not me.');
    expect(await words(who)).toContain(
      'They have answered: tell them what you decide by Mar 21, 2027',
    );

    now = later(20);
    expect(await labels(who)).toEqual(['Keep the licence', 'End it now', 'Give it up for them']);
    const end = (await offered(who)).find(({ change: name }) => name === 'end');
    // They wrote, so they get our reasons, whatever the browser sends.
    expect(end?.words?.optional).toBe(false);
    const { id } = await licenceOf(who);
    expect(end && (await change(id, 'end', bodyOf(end)))).toEqual([422, 'reasons_needed']);
    await press(who, 'End it now', { words: 'The file has your order number.' });
    expect(licenceState(await licenceOf(who))).toEqual({ label: 'Ended by us', tone: 'neutral' });
    expect(await words(who)).toBe('We ended the licence on Mar 23, 2027.');

    expect(await labels(who)).toEqual(['Give it back']);
    await press(who, 'Give it back', { pick: 'wrong', words: 'Somebody had your password.' });
    expect(licenceState(await licenceOf(who)).label).toBe('Active');
    expect(await labels(who)).toEqual(['End the licence', 'Give it up for them']);
  });

  it('every breach has its clause, and only three of them pause a copy at once', async () => {
    now = NOW;
    for (const breach of LICENCE_BREACHES) {
      const who = await buyer();
      const [end] = await offered(who);
      const option = end?.choice?.options.find(({ value }) => value === breach);
      expect([breach, Boolean(option?.paused)]).toEqual([breach, mayPauseLicence(breach)]);
      expect(option?.says).toContain(BREACH_IS[breach].clause);
      const text = await press(who, 'End the licence', {
        ...{ pick: breach, words: 'What we saw.', pause: mayPauseLicence(breach) },
      });
      expect(text).toContain(`That breaks clause ${BREACH_IS[breach].clause} of our Game Licence`);
      expect(Object.keys(BREACHES)).toContain(breach);
      const { status } = await licenceOf(who);
      expect(status).toBe(mayPauseLicence(breach) ? 'suspended' : 'active');
    }
    const who = await buyer();
    const { id } = await licenceOf(who);
    const [end] = await offered(who);
    if (!end) throw new Error('no button');
    const forced = bodyOf(end, { pick: 'bypass', words: 'x', pause: true });
    expect(await change(id, 'plan-end', forced)).toEqual([409, 'may_not_pause']);
  });

  it('keeps a licence, and gives one up as they asked', async () => {
    now = NOW;
    const who = await buyer();
    await press(who, 'End the licence', { pick: 'fraud', words: 'A stolen card.', pause: true });
    expect(await press(who, 'Keep the licence', { pick: 'wrong' })).toContain('we were wrong');
    expect(await words(who)).toBe('They kept the licence on Mar 3, 2027.');
    expect(await press(who, 'Give it up for them')).toContain('You asked us to end your licence');
    expect(await labels(who)).toEqual(['Give it back']);
    expect(await press(who, 'Give it back', { pick: 'asked' })).toContain('You asked us for');
  });

  it('offers nothing for a copy whose money went back, and says what became of it', async () => {
    const who = await buyer({ status: 'refunded' });
    expect(licenceState(await licenceOf(who))).toEqual({ label: 'Refunded', tone: 'neutral' });
    expect(await offered(who)).toEqual([]);
    const lost = await buyer({ status: 'dispute_lost' });
    expect(licenceState(await licenceOf(lost)).label).toBe('Lost in a dispute');
    const open = await buyer({ status: 'disputed' });
    expect(licenceState(await licenceOf(open))).toEqual({ label: 'On hold', tone: 'warning' });
  });

  it('refuses what the page never sends, before anything is decided', async () => {
    now = NOW;
    const who = await buyer();
    const { id } = await licenceOf(who);
    const [end] = await offered(who);
    if (!end) throw new Error('no button');
    const good = bodyOf(end, { pick: 'copies', words: 'What we saw.' });
    const bad: [unknown, unknown][] = [
      [{ ...good, breach: 'being_rude' }, [400, 'invalid_request']],
      [{ ...good, words: null }, [400, 'invalid_request']],
      [{ ...good, words: '  ' }, [400, 'invalid_request']],
      [{ ...good, words: 'x'.repeat(WORDS_MAX + 1) }, [400, 'invalid_request']],
      [{ ...good, reason: '' }, [400, 'invalid_request']],
      [{ ...good, signature: '' }, [400, 'invalid_request']],
      [{ ...good, signature: '<b>Ada</b>' }, [400, 'invalid_request']],
      [{ ...good, pause: 'yes' }, [400, 'invalid_request']],
      [{ ...good, extra: 1 }, [400, 'invalid_request']],
      // No email of ours links to another site: such a one would never go out.
      [{ ...good, words: 'It is at https://files.evil.example/x' }, [422, 'bad_words']],
    ];
    for (const [body, answer] of bad) expect(await change(id, 'plan-end', body)).toEqual(answer);
    expect(await change(id, 'delete', good)).toEqual([404, 'not_found']);
    expect(await change(randomUUID(), 'plan-end', good)).toEqual([404, 'not_found']);
    expect(await change('x', 'plan-end', good)).toEqual([404, 'not_found']);
    expect((await licenceOf(who)).case).toBeNull();
    expect(await lastMail(who)).toBeNull();
    // Our own pages are fine.
    const ours = { ...good, words: `Read ${ORIGIN}/terms/game-licence first.` };
    expect(await change(id, 'plan-end', ours)).toBe(200);
  });

  it('is for founders alone', async () => {
    const who = await buyer();
    const { id } = await licenceOf(who);
    const [end] = await offered(who);
    if (!end) throw new Error('no button');
    const body = bodyOf(end, { pick: 'copies', words: 'What we saw.' });
    expect(await change(id, 'plan-end', body, { cookie: '' })).toEqual([401, 'unauthorized']);
    const theirs = await cookieOf(who.userId, 'twitch');
    expect(await change(id, 'plan-end', body, { cookie: theirs })).toEqual([401, 'unauthorized']);
    expect((await licenceOf(who)).case).toBeNull();
  });

  it('says why nothing was sent to somebody whom no email reaches', async () => {
    now = NOW;
    const who = await buyer();
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${who.email}, 'complaint', 'test')
    `;
    const { id } = await licenceOf(who);
    const [end] = await offered(who);
    if (!end) throw new Error('no button');
    const body = bodyOf(end, { pick: 'copies', words: 'What we saw.' });
    expect(await change(id, 'plan-end', body)).toEqual([409, 'refused']);
  });

  it('has a sentence for every refusal, without a stray word from the code', () => {
    for (const { status, message } of Object.values(LICENCE_PROBLEMS)) {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(message).toMatch(/^[A-Z].+\.$/);
      expect(message).not.toMatch(/_|!/);
    }
  });
});
