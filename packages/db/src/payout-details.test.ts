import { NOTICE_DAYS } from '@sp/config';
import {
  bankDetailsSchema,
  generateKeyEntry,
  listScreener,
  normalizeEmail,
  openBankDetails,
  parseKeyring,
  type BankDetails,
  type NoticeText,
} from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { payableLines } from './balances';
import { decideQueueItem } from './founder-queue';
import type { TransactionalQueue } from './messages';
import { approveBatch, draftPayouts, payoutBatch } from './payout-batches';
import {
  confirmPayoutDetails,
  payoutDetails,
  payoutDetailsLinkState,
  savePayoutDetails,
  settlePayoutDetails,
  tellHeldPayees,
} from './payout-details';
import { books, type Streamer } from './test-books';
import { atOnce, useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-03-01T06:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const key = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
const keys = { sealing: key('SEALING_KEYS'), accounts: key('ACCOUNT_HASH_KEYS') };
const screener = listScreener(['DOE, John Michael']);
const notice = (since: Date): NoticeText => ({
  kind: 'hold',
  subject: 'Your next payout is on hold',
  body: `Since ${since.toISOString().slice(0, 10)}.`,
});

const SWEDISH = bankDetailsSchema.parse({ kind: 'iban', iban: 'SE45 5000 0000 0583 9825 7466' });
const GERMAN = bankDetailsSchema.parse({ kind: 'iban', iban: 'DE89 3704 0044 0532 0130 00' });

describe('payout details as a streamer gives them (plan 7.4, P10; Creator Terms 16)', () => {
  const db = useMigratedDatabase();
  const book = books(() => db.sql, NOW);
  let app: postgres.Sql;
  let founderId = '';
  let now = NOW;
  let jobs: string[] = [];
  const queue: TransactionalQueue = {
    send: async (_name, { payload }) => {
      jobs.push((payload as { messageId: string }).messageId);
      return 'job';
    },
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      max: 6,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    const [founder] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES ('ada@group.test', 'ada@group.test') RETURNING id
    `;
    founderId = founder?.id ?? '';
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  beforeEach(() => {
    [now, jobs] = [NOW, []];
  });

  const save = (
    by: Streamer,
    more: Partial<{ name: string; country: string; bank: BankDetails }> = {},
  ) =>
    savePayoutDetails(
      app,
      queue,
      { keys, screener },
      {
        ...{ creatorId: by.creatorId, name: 'Maya Lind', country: 'SE', bank: SWEDISH },
        ...{ requestId: 'r', now, ...more },
      },
    );
  const shown = (by: Streamer) => payoutDetails(app, keys.sealing, by.creatorId, now);
  const link = (messageId: string, by: Streamer) =>
    payoutDetailsLinkState(app, keys.sealing, { messageId, creatorId: by.creatorId, now });
  const confirm = (messageId: string, by: Streamer) =>
    confirmPayoutDetails(
      app,
      queue,
      { sealing: keys.sealing, screener, notice },
      { messageId, creatorId: by.creatorId, requestId: 'r', now },
    );
  const payable = async (by: Streamer) => (await payableLines(app, by.creatorId, now)).amountCents;
  const versions = (by: Streamer) => db.sql`
    SELECT version, payout_name AS name, country, verified_at AS "verifiedAt",
      sanctions_checked_at AS "checkedAt"
    FROM payout_profiles WHERE creator_id = ${by.creatorId} ORDER BY version
  `;
  const audited = (by: Streamer) => db.sql`
    SELECT action, after FROM audit_log WHERE entity = ${`creator:${by.creatorId}`} ORDER BY id
  `;
  const items = (kind: string) => db.sql<{ id: string; subject: string; evidence: object }[]>`
    SELECT id, subject, evidence FROM founder_queue_items WHERE kind = ${kind} AND status = 'open'
    ORDER BY created_at DESC, id DESC
  `;
  /** Somebody with money to pay, and the details above. */
  const payee = async () => {
    const by = await book.streamer();
    await book.enoughSales(by, 1000n);
    expect(await save(by)).toBe('saved');
    return by;
  };
  /** Asks for a change, and gives the email whose link confirms it. */
  const change = async (by: Streamer, bank = GERMAN) => {
    jobs = [];
    expect(await save(by, { bank })).toBe('link_sent');
    return jobs[0] ?? '';
  };

  it('asks for them once somebody has earned something, and the first count at once', async () => {
    const by = await book.streamer();
    expect(await shown(by)).toEqual({ asked: false, current: null, waiting: null });
    expect(await save(by)).toBe('nothing_earned');

    await book.enoughSales(by, 1000n);
    expect((await shown(by)).asked).toBe(true);
    expect(await save(by)).toBe('saved');
    expect(await versions(by)).toEqual([
      { version: 1, name: 'Maya Lind', country: 'SE', verifiedAt: NOW, checkedAt: NOW },
    ]);
    expect(await shown(by)).toEqual({
      asked: true,
      current: {
        name: 'Maya Lind',
        country: 'SE',
        ending: '7466',
        state: 'ready',
        heldUntil: null,
      },
      waiting: null,
    });
    expect(await payable(by)).toBe(3000n);
    expect(jobs).toEqual([]);
    expect(await audited(by)).toEqual([
      { action: 'payout_profile.add', after: { version: 1, country: 'SE', checked: 'clear' } },
    ]);
    // Once more, and nothing happens.
    expect(await save(by)).toBe('unchanged');
  });

  it('keeps the account only sealed and hashed, and its end sealed by itself', async () => {
    const by = await payee();
    const [row] = await db.sql<{ details: Buffer; keyVersion: number; all: string }[]>`
      SELECT bank_details_encrypted AS details, key_version AS "keyVersion", p::text AS all
      FROM payout_profiles p WHERE creator_id = ${by.creatorId}
    `;
    expect(row?.all).not.toContain('58398257466');
    expect(row?.all).not.toContain('7466');
    const sealed = {
      ciphertext: row?.details ?? Buffer.alloc(0),
      keyVersion: row?.keyVersion ?? 0,
    };
    const of = { creatorId: by.creatorId, version: 1 };
    expect(openBankDetails(keys.sealing, sealed, of)).toEqual(SWEDISH);
  });

  it('sends a link for a change, and pays to the old account until it is opened', async () => {
    const by = await payee();
    now = new Date(NOW.getTime() + HOUR);
    const messageId = await change(by);
    const [mail] = await db.sql`
      SELECT recipient, template_id AS template, kind FROM messages WHERE id = ${messageId}
    `;
    expect(mail).toMatchObject({ template: 'payout.details_confirm', kind: 'service' });
    expect(await versions(by)).toHaveLength(1);
    expect((await shown(by)).waiting).toEqual({
      ending: '3000',
      until: new Date(now.getTime() + 24 * HOUR),
    });
    expect(await payable(by)).toBe(3000n);
    expect(await link(messageId, by)).toEqual({ state: 'waiting', ending: '3000' });

    now = new Date(now.getTime() + 2 * HOUR);
    expect(await confirm(messageId, by)).toBe('done');
    expect(await confirm(messageId, by)).toBe('done');
    expect(await link(messageId, by)).toEqual({ state: 'done', ending: '3000' });
    expect(await shown(by)).toEqual({
      asked: true,
      current: {
        ...{ name: 'Maya Lind', country: 'SE', ending: '3000', state: 'ready' },
        heldUntil: new Date(now.getTime() + 7 * DAY),
      },
      waiting: null,
    });
    expect((await versions(by)).map(({ version }) => version as number)).toEqual([1, 2]);
    expect((await audited(by)).map(({ action }) => action as string)).toEqual([
      'payout_profile.add',
      'payout_profile.change',
    ]);
  });

  it('holds the next payout for 7 days after a change, tells them, and ends by itself', async () => {
    const by = await payee();
    const messageId = await change(by);
    await confirm(messageId, by);
    expect(await payable(by)).toBe(0n);
    const [told] = await db.sql`
      SELECT kind, key, body FROM account_notices WHERE creator_id = ${by.creatorId}
    `;
    expect(told).toEqual({
      ...{ kind: 'hold', key: `bank_change:${messageId}`, body: 'Since 2027-03-01.' },
    });

    now = new Date(NOW.getTime() + NOTICE_DAYS.bankChange * DAY - 1);
    await settlePayoutDetails(app, now);
    expect(await payable(by)).toBe(0n);
    now = new Date(now.getTime() + 1);
    expect(await settlePayoutDetails(app, now)).toBe(true);
    expect(await payable(by)).toBe(3000n);
    expect(await settlePayoutDetails(app, now)).toBe(false);
  });

  it('begins the 7 days again with a second change', async () => {
    const by = await payee();
    await confirm(await change(by), by);
    now = new Date(NOW.getTime() + 5 * DAY);
    await confirm(await change(by, SWEDISH), by);
    now = new Date(NOW.getTime() + 8 * DAY);
    await settlePayoutDetails(app, now);
    expect(await payable(by)).toBe(0n);
    now = new Date(NOW.getTime() + 12 * DAY);
    await settlePayoutDetails(app, now);
    expect(await payable(by)).toBe(3000n);
  });

  it('forgets a change whose link nobody opened within a day, and one that another took over', async () => {
    const by = await payee();
    const first = await change(by);
    const second = await change(
      by,
      bankDetailsSchema.parse({
        kind: 'us',
        routingNumber: '021000021',
        accountNumber: '12345678',
      }),
    );
    expect(await link(first, by)).toEqual({ state: 'replaced', ending: null });
    expect(await confirm(first, by)).toBe('replaced');
    expect((await link(second, by))?.ending).toBe('5678');

    now = new Date(NOW.getTime() + DAY);
    expect((await link(second, by))?.state).toBe('expired');
    expect(await confirm(second, by)).toBe('expired');
    expect((await shown(by)).waiting).toBeNull();
    await settlePayoutDetails(app, now);
    expect(
      await db.sql`SELECT 1 FROM payout_detail_changes WHERE creator_id = ${by.creatorId}`,
    ).toHaveLength(0);
    expect(await versions(by)).toHaveLength(1);
    expect(await payable(by)).toBe(3000n);
  });

  it('gives a link nothing to do in another account, and is none for another email', async () => {
    const [by, other] = [await payee(), await payee()];
    const messageId = await change(by);
    expect(await link(messageId, other)).toEqual({ state: 'other_account', ending: null });
    expect(await confirm(messageId, other)).toBe('other_account');
    expect(await versions(by)).toHaveLength(1);
    const [mail] = await db.sql<{ id: string }[]>`
      INSERT INTO messages (recipient, creator_id, kind, template_id, idempotency_key)
      VALUES ('x@example.test', ${by.creatorId}, 'service', 'account.notice', 'notice:other') RETURNING id
    `;
    expect(await link(mail?.id ?? '', by)).toBeNull();
  });

  it('makes one version of it when the button is pressed twice at once', async () => {
    const by = await payee();
    const messageId = await change(by);
    const outcomes = await atOnce(
      db.sql,
      (tx) => tx`SELECT 1 FROM creators WHERE id = ${by.creatorId} FOR UPDATE`,
      [() => confirm(messageId, by), () => confirm(messageId, by)],
    );
    expect(outcomes).toEqual(['done', 'done']);
    expect(await versions(by)).toHaveLength(2);
  });

  it('takes a payout out of a drafted batch whose payee changes the account meanwhile', async () => {
    const by = await payee();
    const drafted = await draftPayouts(app, now);
    const batchId = drafted?.batchId ?? '';
    const before = await payoutBatch(app, batchId, now);
    const mine = before?.payouts.find(({ creatorId }) => creatorId === by.creatorId);
    expect(mine?.amountCents).toBe(3000n);
    await confirm(await change(by), by);
    const input = { batchId, digest: before?.digest ?? '', founderId, requestId: 'r', now };
    expect(await approveBatch(app, queue, input)).toBe('changed');
    const after = await payoutBatch(app, batchId, now);
    expect(after?.payouts.some(({ creatorId }) => creatorId === by.creatorId)).toBe(false);
  });

  it('sends money neither to a country under sanctions nor to a bank there', async () => {
    const by = await book.streamer();
    await book.enoughSales(by);
    expect(await save(by, { country: 'IR' })).toBe('blocked_country');
    const minsk = bankDetailsSchema.parse({
      kind: 'iban',
      iban: 'BY13 NBRB 3600 9000 0000 2Z00 AB00',
    });
    expect(await save(by, { bank: minsk })).toBe('blocked_account');
    const havana = bankDetailsSchema.parse({
      kind: 'swift',
      bic: 'BFICCUHH',
      accountNumber: '1234567890',
    });
    expect(await save(by, { bank: havana })).toBe('blocked_account');
    expect(await versions(by)).toHaveLength(0);
  });

  it('sends no link to an address that our emails do not reach', async () => {
    const by = await payee();
    const [user] = await db.sql<
      { email: string }[]
    >`SELECT email FROM users WHERE id = ${by.userId}`;
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES (${normalizeEmail(user?.email ?? '')}, 'bounce', 'resend')
    `;
    expect(await save(by, { bank: GERMAN })).toBe('email_stopped');
    expect(await versions(by)).toHaveLength(1);
  });

  it('takes the same details once more after the bank sent a payout back', async () => {
    const by = await payee();
    await db.sql`UPDATE payout_profiles SET needs_update_at = ${now} WHERE creator_id = ${by.creatorId}`;
    expect((await shown(by)).current?.state).toBe('returned');
    await confirm(await change(by, SWEDISH), by);
    expect((await shown(by)).current).toMatchObject({ state: 'ready', ending: '7466' });
  });

  describe('a name on a sanctions list, or like one there (16.5)', () => {
    const listed = async () => {
      const by = await book.streamer();
      await book.enoughSales(by, 1000n);
      expect(await save(by, { name: 'John Doe' })).toBe('saved');
      const [item] = await items('payee_check');
      return { by, item };
    };
    const decide = (id: string, decision: string, reason: string | null = null) =>
      decideQueueItem(app, id, { decision, reason, founderId, now });

    it('waits for a founder, who clears a namesake', async () => {
      const { by, item } = await listed();
      expect(item?.evidence).toEqual({ listed: 'DOE, John Michael' });
      expect(JSON.stringify(item)).not.toContain('John Doe');
      expect((await shown(by)).current?.state).toBe('checking');
      expect(await draftPayouts(app, new Date('2027-05-03T06:00:00Z'))).not.toBeNull();
      await decide(item?.id ?? '', 'clear');
      expect((await shown(by)).current?.state).toBe('ready');
      expect(await payable(by)).toBe(3000n);
    });

    it('is held when a founder cannot rule it out, and they are told once', async () => {
      const { by, item } = await listed();
      await decide(item?.id ?? '', 'hold', 'Same name and country, no birth date');
      expect(await payable(by)).toBe(0n);
      const tell = () => tellHeldPayees(app, queue, { notice, requestId: 'r', now });
      expect(await tell()).toBe(1);
      expect(await tell()).toBe(0);
      const told = await db.sql`
        SELECT kind FROM account_notices WHERE creator_id = ${by.creatorId}
      `;
      expect(told).toHaveLength(1);
    });

    it('is a founder’s to look up while there is no list', async () => {
      const by = await book.streamer();
      await book.enoughSales(by);
      const details = { creatorId: by.creatorId, name: 'Maya Lind', country: 'SE', bank: SWEDISH };
      await savePayoutDetails(
        app,
        queue,
        { keys, screener: listScreener([]) },
        { ...details, requestId: 'r', now },
      );
      expect((await items('payee_check'))[0]?.evidence).toEqual({ listed: null });
      expect((await shown(by)).current?.state).toBe('checking');
    });
  });

  it('shows a founder new bank details that follow a new address', async () => {
    const by = await payee();
    const before = (await items('fraud_flag')).length;
    await confirm(await change(by), by);
    expect(await items('fraud_flag')).toHaveLength(before);
    await db.sql`
      INSERT INTO audit_log (actor, action, entity, at)
      VALUES ('system:email-change', 'user.email_change', ${`user:${by.userId}`}, ${now})
    `;
    now = new Date(NOW.getTime() + 3 * DAY);
    await confirm(await change(by, SWEDISH), by);
    const [flag] = await items('fraud_flag');
    expect(flag).toMatchObject({
      subject: `creator:${by.creatorId}`,
      evidence: { summary: 'New bank details within 30 days of a new address' },
    });
  });
});
