import { randomUUID } from 'node:crypto';

import {
  applyQueueRules,
  clearQueueItem,
  createSessionStore,
  decideQueueItem,
  getQueueItem,
  issueConsoleInvite,
  migrate,
  openQueueItem,
  openQueueItems,
  QUEUE_KINDS,
  queueKind,
  storeReply,
  type QueueEvidence,
  type QueueKinds,
  type RateLimiter,
  type SessionStore,
  type TransactionalQueue,
} from '@sp/db';
import { seedRefundRequest } from '@sp/db/fixtures';
import { books, seedPayee } from '@sp/db/test-books';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  nextInQueue,
  openedItemView,
  queueFormat,
  queueItemView,
  queueRoutes,
  queueRow,
} from './lib/queue';
import { SoftPasskey, type AskedPasskey } from './test-fixtures/soft-passkey';

const ORIGIN = 'https://streamerpay.example';
const allowAll: RateLimiter = { check: async () => ({ allowed: true }) };
const ORDER = '01890a5d-ac96-774b-bcce-b302099a8057';
const REFUND: QueueEvidence['review_refund'] = {
  order_id: ORDER,
  game: 'Horror',
  amount_cents: 2699,
  paid_at: '2027-02-27T20:15:00Z',
  path: 'not_working',
  minutes_played: 12,
  earlier_refunds: 0,
  flagged: false,
  message: '<b>It crashes</b> on the loading screen.',
  attached: [],
};

/**
 * The console's queue (plan 14.2, P36) on a real database as the app role: what a founder reads
 * about an item, in their own zone, and the route that decides one, once, audited.
 */
describe('the console’s queue (plan 14.2, P36)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let sessions: SessionStore;
  let ada = { userId: '', cookie: '' };
  let bo = { userId: '', cookie: '' };
  let buyerCookie = '';
  let nowMs = Date.parse('2027-03-01T09:00:00Z');
  const now = () => new Date(nowMs);
  const keys = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');
  const sealing = keys();
  const deps = () => ({
    sql: app,
    sessions,
    limiter: allowAll,
    origin: ORIGIN,
    env: { TRUSTED_PROXY_HEADER: undefined },
    clock: now,
    sealing,
    queue: async (): Promise<TransactionalQueue> => {
      throw new Error('no decision here sends an email');
    },
  });
  const format = queueFormat({ locale: 'en-GB', timeZone: 'Europe/Stockholm' });

  const decide = (id: string, body: unknown, cookie = ada.cookie, kinds?: QueueKinds) =>
    queueRoutes(deps, kinds).decide(
      new Request(`${ORIGIN}/console/api/queue/${id}/decide`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
      id,
    );
  const answer = async (response: Response) => ({
    status: response.status,
    ...((await response.json()) as { error?: { code: string; message: string } }),
  });
  const openRefund = async (evidence: Partial<QueueEvidence['review_refund']> = {}) => {
    const { refundId } = await seedRefundRequest(db.sql, { at: now() });
    return openQueueItem(app, {
      kind: 'review_refund',
      subject: `refund:${refundId}`,
      evidence: { ...REFUND, ...evidence },
      now: now(),
    });
  };
  const item = async (id: string) => {
    const found = await getQueueItem(app, id);
    if (!found) throw new Error('no item');
    return found;
  };
  /** An item as Ada opens it. */
  const opened = async (id: string, keyring = sealing) =>
    openedItemView(
      await item(id),
      format,
      { id: ada.userId, now: now() },
      { sql: app, sealing: keyring },
    );

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    sessions = createSessionStore(app);
    const founder = async (email: string) => {
      const { userId } = await issueConsoleInvite(db.sql, { email, now: now() });
      const { token } = await sessions.signIn({ userId, method: 'passkey' });
      return { userId, cookie: `__Host-sp_session=${token}` };
    };
    ada = await founder('ada@example.test');
    bo = await founder('bo@example.test');
    const [buyer] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('buyer@example.test', 'buyer@example.test')
      RETURNING id
    `;
    buyerCookie = `__Host-sp_session=${(await sessions.signIn({ userId: buyer?.id ?? '', method: 'email_code' })).token}`;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  it('says what an item is, what happens if nobody decides, and what each decision does', async () => {
    const { id } = await openRefund();
    expect(queueRow(await item(id), format)).toEqual({
      id,
      kind: 'Refund review',
      title: "Horror: the game doesn't work",
      urgent: false,
      note: 'Approve refund',
      at: '4 Mar 2027, 10:00',
    });
    const view = queueItemView(await item(id), format);
    expect(view).toMatchObject({
      opened: '1 Mar 2027, 10:00',
      rule: 'If nobody decides by 4 Mar 2027, 10:00, the rule does: Approve refund.',
      outcome: null,
    });
    // As it was written: the page shows it as text.
    expect(view.sections[1]).toEqual({
      heading: 'What the buyer wrote',
      text: '<b>It crashes</b> on the loading screen.',
    });
    expect(view.decisions).toEqual([
      expect.objectContaining({
        name: 'approve',
        label: 'Approve refund',
        says: 'The buyer gets $26.99 back on their card, and Horror leaves their library.',
        destructive: false,
        reason: 'optional',
        reasonHelp: null,
        choice: null,
      }),
      expect.objectContaining({
        ...{ name: 'decline', destructive: true, reason: 'required' },
        reasonHelp:
          'The buyer reads this, word for word. It also goes in the audit log, with your name.',
      }),
    ]);

    const { id: held } = await openRefund({ flagged: true });
    expect(queueRow(await item(held), format)).toMatchObject({
      note: 'Waits for a founder',
      at: null,
    });
    expect(queueItemView(await item(held), format).rule).toBe(
      'Nothing happens until a founder decides.',
    );
  });

  it('says what goes on by itself, and what not to write where little of it belongs', async () => {
    let subjects = 900;
    const given = async (why: 'new_sign_in' | 'shared_account') => {
      subjects += 1;
      const { id } = await openQueueItem(app, {
        ...{ kind: 'new_details', subject: `payout_profile:${subjects}`, now: now() },
        evidence: { reasons: [{ why, at: now().toISOString(), provider: null }] },
      });
      const { rule, decisions } = queueItemView(await item(id), format);
      return { rule, decisions, own: decisions.find(({ name }) => name === 'own')?.says };
    };
    const watched = await given('new_sign_in');
    expect(watched.rule).toMatch(/^If nobody decides, their payouts go on by themselves: 7 days /);
    expect(watched.own).toContain('once the 7 days are over');
    for (const { name, reasonHelp } of watched.decisions) {
      expect(reasonHelp, name).toMatch(/^Say how you decided, without birth dates/);
    }
    // One account that several streamers gave holds nothing.
    const shared = await given('shared_account');
    expect(shared.rule).toBe('If nobody decides, their payouts go on as usual.');
    expect(shared.own).toBe('Nothing else changes. Their payouts go on as usual.');
  });

  it('decides an item with its reason, audited, and shows who decided what and why', async () => {
    const { id } = await openRefund();
    nowMs += 60_000;
    const response = await decide(id, { decision: 'decline', reason: 'Played it for nine hours' });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ id, decision: 'decline', at: now().toISOString() });
    const [audit] = await db.sql<{ actor: string; action: string; reason: string }[]>`
      SELECT actor, action, reason FROM audit_log WHERE entity = ${`founder_queue_item:${id}`}
    `;
    expect(audit).toEqual({
      actor: `founder:${ada.userId}`,
      action: 'founder_queue.decide',
      reason: 'Played it for nine hours',
    });
    const decided = queueItemView(await item(id), format);
    expect(decided).toMatchObject({
      rule: null,
      decisions: [],
      outcome: {
        text: 'Refund declined by ada@example.test on 1 Mar 2027, 10:01.',
        reason: 'Played it for nine hours',
      },
    });
    expect(queueRow(await item(id), format)).toMatchObject({
      note: 'Refund declined by ada@example.test',
      at: '1 Mar 2027, 10:01',
    });

    // The founder who comes second is told who was first, and changes nothing.
    expect(await answer(await decide(id, { decision: 'approve' }, bo.cookie))).toMatchObject({
      status: 409,
      error: {
        code: 'already_decided',
        message: 'ada@example.test decided this first. Close this to see it.',
      },
    });
    expect((await item(id)).outcome?.decision).toBe('decline');

    // A founder whose account is gone is not named.
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${bo.userId}`;
    const { id: other } = await openRefund();
    await db.sql`UPDATE users SET deleted_at = NULL WHERE id = ${bo.userId}`;
    await decideQueueItem(app, other, { founderId: bo.userId, decision: 'approve', now: now() });
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${bo.userId}`;
    expect(queueRow(await item(other), format).note).toBe('Refund approved by a former founder');
    await db.sql`UPDATE users SET deleted_at = NULL WHERE id = ${bo.userId}`;
  });

  it('says when the rule was first, or stepped back', async () => {
    const { id } = await openRefund();
    // The buyer went to their bank in the meantime, so at the deadline the rule steps back.
    await db.sql`
      UPDATE orders SET status = 'disputed' WHERE id = (
        SELECT order_id FROM refunds WHERE 'refund:' || id::text = ${(await item(id)).subject}
      )
    `;
    nowMs += 3 * 24 * 3600 * 1000;
    await applyQueueRules(app, now());
    expect(queueItemView(await item(id), format).rule).toBe(
      'It no longer decides itself: the buyer’s bank has the money of a disputed payment. It waits for a founder.',
    );
    const kinds: QueueKinds = {
      ...QUEUE_KINDS,
      review_refund: { ...QUEUE_KINDS.review_refund, rule: alwaysRules() },
    };
    const { id: ruled } = await openRefund();
    nowMs += 3 * 24 * 3600 * 1000;
    await applyQueueRules(app, now(), { kinds });
    expect(queueRow(await item(ruled), format)).toMatchObject({
      note: 'Refund approved by its rule',
    });
    expect(queueItemView(await item(ruled), format).outcome?.reason).toBeNull();
    expect(await answer(await decide(ruled, { decision: 'approve' }))).toMatchObject({
      status: 409,
      error: {
        message: 'The deadline passed, so its rule decided this first. Close this to see it.',
      },
    });
  });

  it('says when what a ledger check had found was right again', async () => {
    const { id } = await openQueueItem(app, {
      ...{ kind: 'invariant', subject: `invariant:net:${randomUUID()}`, now: now() },
      evidence: { summary: 'N does not follow from the amounts', facts: [] },
    });
    const by = { actor: 'system:ledger-checks', reason: 'Right again', now: now() };
    expect(await clearQueueItem(app, id, by)).toBe(true);
    expect(queueRow(await item(id), format).note).toBe('Right again by itself');
    expect(queueItemView(await item(id), format).outcome).toEqual({
      text: expect.stringMatching(/^Right again by itself on /),
      reason: null,
    });
    expect(await answer(await decide(id, { decision: 'resolve', reason: 'Fixed' }))).toMatchObject({
      status: 409,
      error: {
        message: 'This is right again, so there is nothing left to decide. Close this to see it.',
      },
    });
  });

  it('refuses a decision that lacks something, or that the item does not offer', async () => {
    const { id } = await openRefund();
    expect(await answer(await decide(id, { decision: 'decline' }))).toMatchObject({
      status: 422,
      error: { code: 'reason_needed', message: 'Say why, for the audit log.' },
    });
    for (const decision of ['confirm', 'constructor', '__proto__']) {
      expect(await answer(await decide(id, { decision }))).toMatchObject({
        status: 422,
        error: { code: 'unknown_decision' },
      });
    }
    expect(
      await answer(await decide(id, { decision: 'approve', choice: 'anything' })),
    ).toMatchObject({ status: 422, error: { code: 'choice_needed' } });
    for (const body of [
      {},
      { decision: 7 },
      { decision: 'approve', reason: 'a\u0000b' },
      { decision: 'approve', reason: 'x'.repeat(501) },
      { decision: 'approve', founderId: bo.userId },
      { decision: 'x'.repeat(41) },
      'not json',
    ]) {
      expect((await decide(id, body)).status).toBe(400);
    }
    for (const missing of ['nope', ORDER, '%00', "' OR 1=1"]) {
      expect(await answer(await decide(missing, { decision: 'approve' }))).toMatchObject({
        status: 404,
        error: { code: 'not_found' },
      });
    }
    expect((await item(id)).outcome).toBeNull();
  });

  it('refuses anyone but a founder signed in with a passkey', async () => {
    const { id } = await openRefund();
    for (const [cookie, status] of [
      ['', 401],
      [buyerCookie, 401],
    ] as const) {
      expect((await decide(id, { decision: 'approve' }, cookie)).status).toBe(status);
    }
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${bo.userId}`;
    expect([401, 403]).toContain((await decide(id, { decision: 'approve' }, bo.cookie)).status);
    await db.sql`UPDATE users SET deleted_at = NULL WHERE id = ${bo.userId}`;
    expect((await item(id)).outcome).toBeNull();
  });

  it('takes the founder’s passkey for a decision that lets money go', async () => {
    const accounts = parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'ACCOUNT_HASH_KEYS');
    const passkey = await new SoftPasskey(ada.userId, ORIGIN).register(app, now());
    const toCheck = async () => {
      const { creatorId } = await books(() => db.sql, now()).streamer();
      const payee = { name: 'John Doe', checked: false };
      const profile = await seedPayee(db.sql, { sealing, accounts }, creatorId, payee);
      const { id } = await openQueueItem(app, {
        ...{ kind: 'payee_check', subject: `payout_profile:${profile}`, now: now() },
        evidence: { listed: 'DOE, John Michael' },
      });
      return { id, profile };
    };
    const checkedAt = async (profile: string) =>
      (
        await db.sql`SELECT sanctions_checked_at AS at FROM payout_profiles WHERE id = ${profile}`
      )[0]?.at as Date | null;
    const asks = async (id: string) => {
      const response = await decide(id, { decision: 'clear' });
      const { error } = (await response.json()) as {
        error: { code: string; options: AskedPasskey };
      };
      expect([response.status, error.code]).toEqual([428, 'passkey_needed']);
      return error.options;
    };
    const [one, two] = [await toCheck(), await toCheck()];

    // A founder's open console is not enough, and what was signed for one payee clears no other.
    const signed = passkey.answer(await asks(one.id));
    expect((await decide(two.id, { decision: 'clear', passkey: signed })).status).not.toBe(200);
    expect(await checkedAt(two.profile)).toBeNull();
    const confirmed = passkey.answer(await asks(one.id));
    expect((await decide(one.id, { decision: 'clear', passkey: confirmed })).status).toBe(200);
    expect(await checkedAt(one.profile)).toEqual(now());

    // Holding money back needs none. Ending that lets it go, and does.
    const held = await decide(two.id, { decision: 'hold', reason: 'No birth date to compare' });
    expect(held.status).toBe(200);
    const { items } = await openQueueItems(app);
    const hold = items.find(({ kind }) => kind === 'payee_hold');
    const end = { decision: 'end', reason: 'Born in 1998, and not in 1951' };
    expect((await decide(hold?.id ?? '', end)).status).toBe(428);
    // Decided by now, so there is nothing to sign for.
    expect((await decide(one.id, { decision: 'clear' })).status).toBe(409);
  });

  it('asks a decision’s own question, and shows the answer', async () => {
    const kinds: QueueKinds = {
      ...QUEUE_KINDS,
      alert: queueKind({
        label: 'Notice',
        subjects: ['alert'],
        once: false,
        evidence: z.strictObject({ summary: z.string(), picked: z.string().nullable() }),
        title: ({ summary }) => summary,
        show: ({ summary }) => [{ heading: 'What', text: summary }],
        decisions: {
          sort: {
            label: 'Sort',
            done: 'Sorted',
            says: () => 'It is filed under your answer.',
            reason: 'optional',
            choice: {
              label: 'Under',
              options: [
                { value: 'left', label: 'Left', says: 'It goes left.' },
                { value: 'right', label: 'Right', says: 'It goes right.' },
              ],
              initial: ({ picked }) => picked,
            },
          },
        },
      }),
    };
    const { id } = await openQueueItem(
      app,
      {
        kind: 'alert',
        subject: 'alert:choice',
        evidence: { summary: 'Which way?', picked: 'left' } as never,
        now: now(),
      },
      kinds,
    );
    expect(queueItemView(await item(id), format, kinds).decisions[0]?.choice).toMatchObject({
      label: 'Under',
      initial: 'left',
    });
    expect(await answer(await decide(id, { decision: 'sort' }, ada.cookie, kinds))).toMatchObject({
      status: 422,
      error: { message: 'Pick an answer first.' },
    });
    expect(
      (await decide(id, { decision: 'sort', choice: 'right' }, ada.cookie, kinds)).status,
    ).toBe(200);
    expect(queueRow(await item(id), format, kinds).note).toBe('Sorted: Right by ada@example.test');
  });

  it('reads the words of a reply as it is opened, and takes a founder’s category for it (11.3)', async () => {
    const text = '<b>Count me in</b>, though a manager answers my mail.';
    const reply = await storeReply(
      app,
      { queue: { send: async () => 'job' }, sealing },
      {
        providerMessageId: `test:${randomUUID()}`,
        sender: 'manager@agency.example',
        senderCheck: 'pass',
        words: { subject: 'Re: Hi', text, whole: false, attachments: 0, quotedFor: [] },
        automatic: null,
        receivedAt: now(),
      },
      { requestId: 'req-1', now: now() },
    );
    if (reply.status !== 'stored') throw new Error(reply.status);
    const { id } = await openQueueItem(app, {
      kind: 'reply',
      subject: `inbound_reply:${reply.id}`,
      evidence: {
        why: 'Claude declined to answer',
        category: null,
        topics: ['money_dispute', 'payouts'],
      },
      now: now(),
    });
    const view = await opened(id);
    expect(view.sections.map((section) => section.heading)).toEqual([
      'What they wrote',
      'The email',
      'Why it is here',
    ]);
    expect(view.sections[0]?.text).toBe(text);
    expect(view.sections[2]?.rows).toEqual([
      { label: 'Reason', value: { text: 'Claude declined to answer' } },
      { label: 'Category', value: { text: 'Not sorted' } },
      { label: 'About', value: { text: 'Money dispute, payouts' } },
    ]);
    // The queue's own copy says why it is there, and nothing of what was written, or by whom.
    expect(JSON.stringify(queueItemView(await item(id), format))).not.toMatch(/agency|Count me/);
    // With the keys gone it can still be decided.
    const locked = await opened(id, keys());
    expect(locked.sections[0]?.text).toBe('It cannot be opened with the keys we have.');

    expect(view.decisions[0]).toMatchObject({ name: 'sort', choice: { initial: null } });
    expect(await answer(await decide(id, { decision: 'sort' }))).toMatchObject({
      status: 422,
      error: { code: 'choice_needed' },
    });
    expect((await decide(id, { decision: 'sort', choice: 'interested' })).status).toBe(200);
    const [stored] = await db.sql`
      SELECT human_label, settled_at FROM inbound_replies WHERE id = ${reply.id}
    `;
    expect(stored).toEqual({ human_label: 'interested', settled_at: null });
    const decided = await opened(id);
    expect(decided.outcome?.text).toMatch(/^Sorted: Interested by ada@example\.test on /);
    expect(decided.sections[0]?.text).toBe(text);

    // A kind that keeps all of its evidence reads nothing more.
    const flag = await openQueueItem(app, {
      kind: 'fraud_flag',
      subject: 'code:MAYA',
      evidence: { summary: 'Eight sales in an hour, from two cards', facts: [] },
      now: now(),
    });
    expect(await opened(flag.id)).toEqual(queueItemView(await item(flag.id), format));
  });

  it('still shows an item whose evidence an earlier version stored', async () => {
    const [old] = await db.sql<{ id: string }[]>`
      INSERT INTO founder_queue_items (kind, subject, evidence)
      VALUES ('invariant', 'invariant:old', '{"from_before": "<script>"}') RETURNING id
    `;
    const stored = await item(old?.id ?? '');
    const view = queueItemView(stored, format);
    expect(view.title).toBe('Ledger check');
    expect(view.sections).toEqual([
      { heading: 'As it was stored', text: '{\n  "from_before": "<script>"\n}' },
    ]);
    expect(view.decisions.map((d) => [d.label, d.says])).toEqual([
      ['Mark as fixed', 'This records your decision and closes the item.'],
      ['Leave it as it is', 'This records your decision and closes the item.'],
    ]);
    // A decision that would change something from evidence it cannot read is not offered.
    const kinds: QueueKinds = {
      ...QUEUE_KINDS,
      invariant: queueKind({
        label: 'Ledger check',
        subjects: ['invariant'],
        once: false,
        evidence: z.strictObject({ summary: z.string() }),
        title: ({ summary }) => summary,
        show: () => [],
        decisions: {
          close: {
            label: 'Close',
            done: 'Closed',
            says: () => 'It closes.',
            reason: 'optional',
            apply: async () => undefined,
          },
        },
      }),
    };
    expect(queueItemView(stored, format, kinds).decisions).toEqual([]);
  });

  it('opens the next item after a decision, or the one before the last', async () => {
    const { items } = await openQueueItems(app);
    expect(items.length).toBeGreaterThan(2);
    expect(nextInQueue(items, items[0]?.id ?? '')).toBe(items[1]?.id);
    expect(nextInQueue(items, items.at(-1)?.id ?? '')).toBe(items.at(-2)?.id);
    expect(nextInQueue(items, 'decided-by-someone-else')).toBe(items[0]?.id);
    expect(nextInQueue(items.slice(0, 1), items[0]?.id ?? '')).toBeNull();
    expect(nextInQueue([], 'x')).toBeNull();
  });
});

/** The refund rule with nothing in its way. */
const alwaysRules = () => ({
  decision: 'approve',
  days: () => 3,
  blocked: async () => null,
});
