import { randomUUID } from 'node:crypto';

import {
  askForDraft,
  createSessionStore,
  draftState,
  finishDraft,
  getQueueItem,
  issueConsoleInvite,
  MESSAGE_SEND_JOB,
  migrate,
  openQueueItem,
  storeReply,
  unsubscribeAddress,
  type DraftWords,
  type LetterStart,
  type RateLimiter,
  type ReplyDraftOutcome,
  type ReplyWords,
  type SessionStore,
} from '@sp/db';
import { ANSWER_MAX, generateKeyEntry, parseKeyring } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeFinding } from './chrome/letter-copy';
import { checkLetter } from './lib/letters';
import { startMessageQueue, type MessageQueue } from './lib/message-queue';
import { openedItemView, queueFormat, queueRoutes } from './lib/queue';

const ORIGIN = 'https://streamerpay.example';
const START = new Date('2027-03-01T09:00:00Z');

/** What a founder types, and who it is for. */
const facts: LetterStart['facts'] = { formDate: '2026-11-12', figures: null };
const maya = { to: 'maya@streams.example', facts };
const typed = {
  subject: 'Re: Your streams',
  text: 'You get {{creator_share}} of each sale after sales tax and card fees.',
  signature: 'Ada',
};

describe('the check of an email that a founder writes (plan 11.3, 11.5)', () => {
  const check = (
    over: Partial<typeof typed> = {},
    person: Pick<LetterStart, 'to' | 'facts'> = maya,
    now = START,
  ) => checkLetter({ ...typed, ...over }, person, { ourHosts: ['streamerpay.example'], now });
  /** What is wrong, by field and in words. */
  const wrong = (...given: Parameters<typeof check>) => {
    const checked = check(...given);
    return checked.ok
      ? 'nothing'
      : checked.problems.map(({ field, ...found }) => [field, describeFinding(found)]);
  };
  const doubts = (text: string) => {
    const checked = check({ text });
    if (!checked.ok) throw new Error('refused');
    return checked.doubts.map(describeFinding);
  };

  it('fills the slots with the terms in force and what holds for this person', () => {
    expect(
      check({
        text: 'On {{form_date}} you left us your address.\r\n\r\n\r\n{{creator_share}} it is.',
      }),
    ).toMatchObject({
      ok: true,
      letter: {
        subject: 'Re: Your streams',
        text: 'On Nov 12, 2026 you left us your address.\n\n30% it is.',
        signature: 'Ada',
      },
      doubts: [],
    });
    const creator = {
      to: 'sam@streams.example',
      facts: { formDate: null, figures: { pendingCents: 5_334n, salesCount: 7 } },
    };
    expect(
      check({ text: '{{sales_count}} sales, {{pending_total}} on the way.' }, creator),
    ).toMatchObject({ letter: { text: '7 sales, $53.34 on the way.' } });
  });

  it('refuses a slot that has no value for this person, or that does not exist', () => {
    expect(wrong({ text: 'You have {{pending_total}} on the way.' })).toEqual([
      ['text', 'There is no value for {{pending_total}} for this person'],
    ]);
    expect(
      wrong({ text: 'You get {{your_share}} or {{creator_share}}k or {{creator_share.' }),
    ).toEqual(
      expect.arrayContaining([
        ['text', expect.stringContaining('“{{your_share}}”')],
        ['text', expect.stringContaining('“{{creator_share.”')],
      ]),
    );
    expect(wrong({ subject: 'You get {{creator_share}}' })).toEqual([
      ['subject', 'The subject takes no slots. Write it out'],
    ]);
  });

  it('lets no foreign link through, however sure the founder is, and leaves ours', () => {
    for (const link of [
      'https://evil.example/login',
      'evil.example',
      'evil[.]example',
      'https://streamerpay.example.evil.test/join',
      'http://streamerpay.example',
    ]) {
      expect(wrong({ text: `Go to ${link} now.` }), link).not.toBe('nothing');
      expect(wrong({ subject: `Re: ${link}` }), link).not.toBe('nothing');
    }
    expect(wrong({ text: 'Go to evil.example now.' })).toEqual([
      ['text', 'A link that isn’t ours, “evil.example”'],
    ]);
    expect(wrong({ text: 'Start here: https://streamerpay.example/join' })).toBe('nothing');
  });

  it('asks about figures, and leaves them to the founder', () => {
    expect(doubts('We answered within 24 hours.')).toEqual([
      expect.stringContaining('“2”'),
      expect.stringContaining('“4”'),
    ]);
    expect(doubts('It costs $5.')).toHaveLength(2);
    expect(doubts('We’ll look into it.')).toEqual([]);
    // Their own subject line is theirs.
    expect(check({ subject: 'Re: 3 questions about your 30%' })).toMatchObject({
      ok: true,
      doubts: [],
    });
  });

  it('wants something in every field, and a first name under it', () => {
    expect(wrong({ subject: ' ', text: '\n\u200B\n', signature: '' })).toEqual([
      ['subject', 'Write something here first'],
      ['text', 'Write something here first'],
      ['signature', 'Sign with a first name, in Latin letters'],
    ]);
    for (const signature of ['Ada <b>', 'https://evil.example', 'Ада', '7', 'x'.repeat(41)]) {
      expect(wrong({ signature }), signature).toEqual([
        ['signature', 'Sign with a first name, in Latin letters'],
      ]);
    }
    for (const signature of ['Björn', 'Åsa', 'Mary Ann', "D'Arcy", 'J.-P. ']) {
      expect(wrong({ signature }), signature).toBe('nothing');
    }
  });

  it('takes away what cannot be seen, and reads one line as one line', () => {
    const checked = check({
      subject: 'Re:\u00A0Your\nstreams\u200B',
      text: '\uFEFFOne.\u2028Two.\u0000',
      signature: ' Ada\t',
    });
    expect(checked).toMatchObject({
      ok: true,
      letter: { subject: 'Re: Your streams', text: 'One.\nTwo.', signature: 'Ada' },
    });
  });

  it('stands for exactly this email, to this person, with these doubts', () => {
    const seen = (...given: Parameters<typeof check>) => {
      const checked = check(...given);
      if (!checked.ok) throw new Error('refused');
      return checked.seen;
    };
    const first = seen();
    expect(seen()).toBe(first);
    // The same email, typed another way.
    expect(seen({ text: `${typed.text}  \n\n`, subject: ' Re: Your  streams' })).toBe(first);
    expect(
      new Set([
        first,
        seen({ subject: 'Re: Your stream' }),
        seen({ text: `${typed.text} Thanks.` }),
        seen({ signature: 'Bo' }),
        seen({}, { ...maya, to: 'sam@streams.example' }),
        // It would say another figure by now.
        seen({ text: 'On {{form_date}} you wrote.' }),
        seen({ text: 'On {{form_date}} you wrote.' }, maya, new Date('2026-12-01T09:00:00Z')),
      ]).size,
    ).toBe(7);
    // The same email, its figure typed by hand: the check doubts it.
    const bySlot = check({ text: 'You get {{creator_share}} of each sale after sales tax.' });
    if (!bySlot.ok) throw new Error('refused');
    expect(bySlot.doubts).toEqual([]);
    expect(seen({ text: bySlot.letter.text })).not.toBe(bySlot.seen);
  });
});

/**
 * The console's routes for a founder's email (plan 11.3, P22), on a real database and job queue as
 * the app role: what `letter` shows is what `decide` sends, once, with the founder's decision.
 */
describe('sending an answer from the queue (plan 11.3, 14.2, P22)', () => {
  const db = useTestDatabase();
  const sealing = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
  const queueErrors: unknown[] = [];
  let app: postgres.Sql;
  let sessions: SessionStore;
  let queue: MessageQueue;
  let ada = { userId: '', cookie: '' };
  let bo = { userId: '', cookie: '' };
  let now = START;

  const deps = () => ({
    sql: app,
    sessions,
    limiter: allowAll,
    origin: ORIGIN,
    env: { TRUSTED_PROXY_HEADER: undefined },
    clock: () => now,
    sealing,
    queue: async () => queue,
  });
  const post = async (
    route: 'letter' | 'decide',
    id: string,
    body: unknown,
    cookie = ada.cookie,
  ) => {
    const response = await queueRoutes(deps)[route](
      new Request(`${ORIGIN}/console/api/queue/${id}/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify(body),
      }),
      id,
    );
    const { error, ...rest } = (await response.json()) as {
      error?: { code: string; message: string; problems?: { field: string; says: string }[] };
      to?: string;
      subject?: string;
      text?: string;
      signature?: string;
      doubts?: string[];
      seen?: string;
      decision?: string;
    };
    return { status: response.status, ...rest, ...(error ? { error } : {}) };
  };
  const show = (id: string, over: object = {}, cookie?: string) =>
    post('letter', id, { decision: 'answer', ...typed, ...over }, cookie);
  /** Sends what a founder has just looked at. */
  const send = async (id: string, over: object = {}, cookie?: string) => {
    const shown = await show(id, over, cookie);
    return post(
      'decide',
      id,
      { decision: 'answer', letter: { ...typed, ...over, seen: shown.seen ?? '', sure: false } },
      cookie,
    );
  };

  let people = 0;
  /** A lead's question before the founders, with the draft Claude made of an answer to it. */
  const question = async (
    draft: {
      outcome: Exclude<ReplyDraftOutcome, 'waiting'>;
      words?: Partial<DraftWords>;
    } | null = {
      outcome: 'drafted',
      words: {},
    },
    words: Partial<ReplyWords> = {},
  ) => {
    people += 1;
    const email = `maya-${people}@streams.example`;
    await db.sql`
      INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok, status, form_date)
      VALUES (${email}, ${email}, ${randomUUID()}, true, 'in_sequence', '2026-11-12')
    `;
    const noQueue = { send: async () => 'job' };
    const stored = await storeReply(
      app,
      { queue: noQueue, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        sender: email,
        senderCheck: 'pass',
        words: {
          subject: 'Your streams',
          text: 'How much do I get?',
          whole: false,
          attachments: 0,
          quotedFor: [],
          ...words,
        },
        automatic: null,
        receivedAt: now,
      },
      { requestId: 'req-1', now },
    );
    if (stored.status !== 'stored') throw new Error(stored.status);
    const replyId = stored.id;
    await app.begin((tx) => askForDraft(tx, noQueue, replyId, { requestId: 'req-1', now }));
    if (draft) {
      const [entry] = await db.sql<{ id: string }[]>`
        SELECT id FROM answer_bank WHERE question = 'How much do I earn?'
      `;
      await finishDraft(
        app,
        sealing,
        replyId,
        {
          outcome: draft.outcome,
          ...(draft.words
            ? {
                words: { text: typed.text, missing: '', doubt: null, problems: [], ...draft.words },
                answerIds: draft.outcome === 'drafted' ? [entry?.id ?? ''] : [],
              }
            : {}),
        },
        now,
      );
    }
    const { id } = await openQueueItem(app, {
      kind: 'reply',
      subject: `inbound_reply:${replyId}`,
      evidence: { why: 'They ask a question', category: 'question', topics: ['earnings'] },
      now,
    });
    return { id, replyId, email };
  };
  const opened = async (id: string, founder = ada) => {
    const item = await getQueueItem(app, id);
    if (!item) throw new Error('no item');
    const format = queueFormat({ locale: 'en-US', timeZone: 'UTC' });
    return openedItemView(item, format, { id: founder.userId, now }, { sql: app, sealing });
  };
  const messagesTo = (email: string) => db.sql<{ id: string; kind: string; template_id: string }[]>`
    SELECT id, kind, template_id FROM messages WHERE recipient = ${email}
  `;
  const sendJobs = () => db.sql<{ payload: { messageId: string } }[]>`
    SELECT data->'payload' AS payload FROM pgboss.job WHERE name = ${MESSAGE_SEND_JOB}
  `;

  beforeAll(async () => {
    // The hosts that are ours, which a link in an email may lead to.
    vi.stubEnv('APP_ENV', 'test');
    vi.stubEnv('PUBLIC_ORIGIN', ORIGIN);
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    queue = await startMessageQueue(app, (error) => queueErrors.push(error));
    const founder = async (email: string) => {
      const { userId } = await issueConsoleInvite(db.sql, { email, now: START });
      const { token } = await sessions.signIn({ userId, method: 'passkey' });
      return { userId, cookie: `__Host-sp_session=${token}` };
    };
    ada = await founder('ada@example.test');
    bo = await founder('bo@example.test');
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    vi.unstubAllEnvs();
    await queue.stop();
    expect(queueErrors).toEqual([]);
    await app.end({ timeout: 5 });
  });
  beforeEach(async () => {
    now = START;
    await db.sql`DELETE FROM pgboss.job`;
  });

  it('starts from Claude’s draft, addressed, with what a founder should know about it', async () => {
    const { id, email } = await question({
      outcome: 'drafted',
      words: { missing: 'Asks about crypto.', doubt: 'low_confidence' },
    });
    const view = await opened(id);
    expect(view.letter).toEqual({
      decision: 'answer',
      to: email,
      subject: 'Re: Your streams',
      text: typed.text,
      signature: '',
      notes: [
        'Claude’s draft comes from “How much do I earn?” in the answer bank.',
        'Not in the answer bank: Asks about crypto.',
        'Claude is not sure of it.',
      ],
      waiting: false,
      blocked: null,
    });
    expect(view.decisions[0]).toMatchObject({ name: 'answer', label: 'Send answer' });
    expect((await opened((await question(null)).id)).letter).toMatchObject({
      text: '',
      waiting: true,
    });
  });

  it('shows a draft that broke the rules beside the letter, never in it', async () => {
    const { id } = await question({
      outcome: 'rejected',
      words: {
        text: 'You get <b>$40</b> at evil.example.',
        problems: [
          { kind: 'currency_sign', found: '$' },
          { kind: 'link', found: 'evil.example' },
        ],
      },
    });
    const view = await opened(id);
    expect(view.letter?.text).toBe('');
    expect(view.sections.at(-1)).toEqual({
      heading: 'Claude’s draft, not used',
      text: 'You get <b>$40</b> at evil.example.',
      rows: [
        { label: 'Problem', value: { text: expect.stringContaining('“$”') as string } },
        { label: 'Problem', value: { text: 'A link that isn’t ours, “evil.example”' } },
      ],
    });
  });

  it('shows the email as it would go out, and sends nothing', async () => {
    const { id, email } = await question();
    const shown = await show(id);
    expect(shown).toEqual({
      status: 200,
      to: email,
      subject: 'Re: Your streams',
      text: 'You get 30% of each sale after sales tax and card fees.',
      signature: 'Ada',
      doubts: [],
      seen: expect.any(String) as string,
    });
    expect(await messagesTo(email)).toEqual([]);
    expect(await sendJobs()).toEqual([]);
    expect((await getQueueItem(app, id))?.outcome).toBeNull();
    const audited = await db.sql`
      SELECT 1 FROM audit_log WHERE entity = ${`founder_queue_item:${id}`}
    `;
    expect(audited).toEqual([]);
  });

  it('sends what was shown, once, with its job and the decision', async () => {
    const { id, replyId, email } = await question();
    expect(await send(id)).toMatchObject({ status: 200, decision: 'answer' });
    const messages = await messagesTo(email);
    expect(messages).toMatchObject([{ kind: 'reply', template_id: 'reply.answer' }]);
    expect((await sendJobs()).map(({ payload }) => payload)).toEqual([
      { messageId: messages[0]?.id },
    ]);
    const view = await opened(id);
    expect(view.outcome?.text).toMatch(/ by ada@example\.test on /);
    expect(view.letter).toBeNull();
    expect(view.sections).toContainEqual(
      expect.objectContaining({
        heading: 'What we answered',
        text: 'You get 30% of each sale after sales tax and card fees.\n\nAda',
      }),
    );
    // The next one is signed the same.
    expect((await opened((await question()).id)).letter?.signature).toBe('Ada');
    expect((await opened((await question()).id, bo)).letter?.signature).toBe('');

    // Pressing it again, or another founder doing it, sends nothing more.
    expect(await send(id)).toMatchObject({ status: 409, error: { code: 'already_decided' } });
    expect(await show(id, {}, bo.cookie)).toMatchObject({
      status: 409,
      error: {
        code: 'already_decided',
        message: 'ada@example.test decided this first. Close this to see it.',
      },
    });
    expect(await messagesTo(email)).toHaveLength(1);
    expect((await draftState(app, replyId))?.open).toBe(false);
  });

  it('sends one email when two founders press at the same moment', async () => {
    const { id, email } = await question();
    const letters = await Promise.all([
      show(id, { signature: 'Ada' }),
      show(id, { signature: 'Bo' }, bo.cookie),
    ]);
    const results = await Promise.all(
      letters.map(({ seen }, i) =>
        post(
          'decide',
          id,
          {
            decision: 'answer',
            letter: { ...typed, signature: i === 0 ? 'Ada' : 'Bo', seen, sure: false },
          },
          i === 0 ? ada.cookie : bo.cookie,
        ),
      ),
    );
    expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
    expect(await messagesTo(email)).toHaveLength(1);
    expect(await sendJobs()).toHaveLength(1);
  });

  it('sends only the email the founder looked at', async () => {
    const { id, email } = await question();
    const { seen } = await show(id);
    for (const changed of [
      { text: 'You get {{creator_share}} of everything.' },
      { subject: 'Re: Something else' },
      { signature: 'Bo' },
    ]) {
      expect(
        await post('decide', id, {
          decision: 'answer',
          letter: { ...typed, ...changed, seen, sure: true },
        }),
      ).toMatchObject({ status: 409, error: { code: 'letter_changed' } });
    }
    expect(await messagesTo(email)).toEqual([]);
    expect((await getQueueItem(app, id))?.outcome).toBeNull();
  });

  it('sends what the check doubts only once the founder has said that it is right', async () => {
    const { id, email } = await question();
    const text = 'We answer within 2 days.';
    const shown = await show(id, { text });
    expect(shown.doubts).toEqual([expect.stringContaining('“2”')]);
    const letter = { ...typed, text, seen: shown.seen };
    expect(
      await post('decide', id, { decision: 'answer', letter: { ...letter, sure: false } }),
    ).toMatchObject({ status: 422, error: { code: 'letter_unsure' } });
    expect(await messagesTo(email)).toEqual([]);
    expect(
      await post('decide', id, { decision: 'answer', letter: { ...letter, sure: true } }),
    ).toMatchObject({ status: 200 });
    const [audit] = await db.sql<{ after: { effect?: { accepted?: string[] } } }[]>`
      SELECT after FROM audit_log WHERE entity = ${`founder_queue_item:${id}`}
    `;
    expect(JSON.stringify(audit?.after)).toContain('"accepted":["digit"]');
    // The log says that they accepted it, never what they wrote or to whom.
    expect(JSON.stringify(audit)).not.toMatch(/2 days|streams\.example/);
  });

  it('says field by field what cannot go out, whatever the founder says', async () => {
    const { id, email } = await question();
    const bad = { subject: '', text: 'See evil.example.', signature: '7' };
    const refused = {
      status: 422,
      error: {
        code: 'letter_refused',
        message: 'It can’t go out like this.',
        problems: [
          { field: 'subject', says: 'Write something here first' },
          { field: 'text', says: 'A link that isn’t ours, “evil.example”' },
          { field: 'signature', says: 'Sign with a first name, in Latin letters' },
        ],
      },
    };
    expect(await show(id, bad)).toEqual(refused);
    expect(
      await post('decide', id, {
        decision: 'answer',
        letter: { ...bad, seen: 'whatever', sure: true },
      }),
    ).toEqual(refused);
    for (const body of [
      { ...typed },
      { decision: 'answer', ...typed, text: 'x'.repeat(ANSWER_MAX + 1) },
      { decision: 'answer', ...typed, to: 'someone@else.example' },
      { decision: 'answer', subject: 1, text: '', signature: '' },
    ]) {
      expect((await post('letter', id, body)).status).toBe(400);
    }
    expect(await messagesTo(email)).toEqual([]);
  });

  it('wants the email with the decision that sends it, and with no other', async () => {
    const { id, email } = await question();
    expect(await post('decide', id, { decision: 'answer' })).toMatchObject({
      status: 422,
      error: { code: 'letter_needed', message: 'Write the email first.' },
    });
    const { seen } = await show(id);
    for (const decision of ['done', 'sort', 'constructor']) {
      expect(await show(id, { decision })).toMatchObject({
        status: 422,
        error: { code: 'unknown_decision' },
      });
      expect(
        await post('decide', id, { decision, letter: { ...typed, seen, sure: true } }),
      ).toMatchObject({ status: 422, error: { code: 'unknown_decision' } });
    }
    // Closing it without an answer sends nothing.
    expect(await post('decide', id, { decision: 'done' })).toMatchObject({ status: 200 });
    expect(await messagesTo(email)).toEqual([]);

    const { id: other } = await openQueueItem(app, {
      kind: 'alert',
      subject: `alert:${randomUUID()}`,
      evidence: { summary: 'Something happened', facts: [] },
      now,
    });
    expect(await show(other)).toMatchObject({
      status: 422,
      error: { code: 'unknown_decision' },
    });
  });

  it('offers no answer to someone we may not write to, and sends none', async () => {
    const { id, email } = await question();
    const { seen } = await show(id);
    now = new Date(START.getTime() + 60_000);
    await unsubscribeAddress(app, email, { source: 'one_click', now });
    const view = await opened(id);
    const why = 'They asked us to stop writing to them, so nothing can be sent.';
    expect(view.letter?.blocked).toBe(why);
    expect(view.decisions.map(({ name }) => name)).not.toContain('answer');
    const refused = { status: 409, error: { code: 'refused', message: why } };
    expect(await show(id)).toMatchObject(refused);
    expect(
      await post('decide', id, { decision: 'answer', letter: { ...typed, seen, sure: true } }),
    ).toMatchObject(refused);
    expect(await messagesTo(email)).toEqual([]);
    // It can still be closed.
    expect(await post('decide', id, { decision: 'done' })).toMatchObject({ status: 200 });
  });

  it('is for founders only, and for items that exist', async () => {
    const { id } = await question();
    expect((await show(id, {}, '')).status).toBe(401);
    expect(
      (
        await post(
          'decide',
          id,
          { decision: 'answer', letter: { ...typed, seen: 'x', sure: true } },
          '',
        )
      ).status,
    ).toBe(401);
    for (const missing of ['nope', randomUUID(), '%00', "' OR 1=1"]) {
      expect(await show(missing)).toMatchObject({ status: 404, error: { code: 'not_found' } });
    }
  });
});
