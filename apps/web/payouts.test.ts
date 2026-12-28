import { randomUUID } from 'node:crypto';

import {
  bankFileStore,
  byBankFile,
  createSessionStore,
  draftPayouts,
  exportPayoutBatch,
  issueConsoleInvite,
  migrate,
  payoutBatch,
  placeHold,
  takeSalesBack,
} from '@sp/db';
import { books, seedPayee, type Streamer } from '@sp/db/test-books';
import { generateKeyEntry, parseKeyring } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { centsTyped, payoutRoutes } from './lib/payouts';
import { SoftPasskey, type AskedPasskey } from './test-fixtures/soft-passkey';

const ORIGIN = 'https://streamerpay.test';
const NOW = new Date('2027-03-01T09:00:00Z');
const DAY = 86_400_000;
const keyring = (name: string) => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, name);
const sealing = keyring('SEALING_KEYS');
const accounts = keyring('ACCOUNT_HASH_KEYS');

describe('what a founder types as a bank charge', () => {
  it('is dollars and cents, to the cent, or nothing', () => {
    expect(['12.50', ' $4 ', '0.05', '99999.99'].map(centsTyped)).toEqual([
      1250n,
      400n,
      5n,
      9999999n,
    ]);
    for (const wrong of ['', '12,50', '1.5', '-3', '1e3', '100000', 'free', '.50', '1.005']) {
      expect(centsTyped(wrong), wrong).toBeNull();
    }
  });
});

describe('the payout routes (plan 7.2, 7.3, 14.2)', () => {
  const db = useTestDatabase();
  let app: postgres.Sql;
  let cookie = '';
  let founderId = '';
  let passkey: SoftPasskey;
  let now = NOW;
  let jobs: [name: string, payload: object][] = [];
  const queue = {
    send: async (name: string, { payload }: { payload: object }) => {
      jobs.push([name, payload]);
      return 'job';
    },
  };
  const { streamer, enoughSales, refund } = books(() => db.sql, NOW);
  const routes = () =>
    payoutRoutes(() => ({
      sql: app,
      sessions: createSessionStore(app, { clock: () => now }),
      limiter: { check: async () => ({ allowed: true }) },
      origin: ORIGIN,
      env: { TRUSTED_PROXY_HEADER: undefined },
      clock: () => now,
      queue: async () => queue,
      sealing: () => sealing,
    }));
  type Route = keyof ReturnType<typeof payoutRoutes>;

  /** One request; `who` is the session cookie. */
  const post = async (route: Route, id: string, body: object, who = cookie) => {
    const request = new Request(`${ORIGIN}/console/api/payouts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(who ? { cookie: who } : {}) },
      body: JSON.stringify(body),
    });
    const response = await routes()[route](request, id);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const json = (await response.json()) as Record<string, unknown> & {
      error?: { code: string; options?: AskedPasskey };
    };
    return { status: response.status, code: json.error?.code, json };
  };
  /** As `confirmedRequest` in the browser: signs what the server asks for, and sends it again. */
  const confirmed = async (route: Route, id: string, body: object = {}) => {
    const asked = await post(route, id, body);
    expect([asked.status, asked.code], route).toEqual([428, 'passkey_needed']);
    const options = asked.json.error?.options;
    if (!options) throw new Error('nothing to sign');
    return post(route, id, { ...body, passkey: passkey.answer(options) });
  };

  const payee = async (cents = 1000n): Promise<{ by: Streamer; sales: { orderId: string }[] }> => {
    const by = await streamer();
    const sales = await enoughSales(by, cents);
    await seedPayee(db.sql, { sealing, accounts }, by.creatorId);
    return { by, sales };
  };
  const batchOf = async (id: string) => {
    const batch = await payoutBatch(app, id, now);
    if (!batch) throw new Error('no such batch');
    return batch;
  };
  const drafted = async () => {
    const batch = await draftPayouts(app, now);
    return batchOf(batch?.batchId ?? '');
  };
  /** As the worker does once a batch is approved. */
  const handOver = (batchId: string) => {
    const clock = () => now;
    const provider = byBankFile(bankFileStore(app, { sealing, accounts }, clock));
    return exportPayoutBatch({ sql: app, sealing, provider, clock }, batchId);
  };
  const exported = async () => {
    const { id, digest } = await drafted();
    expect((await confirmed('approve', id, { digest })).status).toBe(200);
    await handOver(id);
    jobs = [];
    return batchOf(id);
  };
  /** When a file of the batch was last taken along, as a page that is up to date says it. */
  const taken = async (id: string) => (await batchOf(id)).fileTakenAt?.toISOString() ?? null;
  const takeFile = async (id: string) => confirmed('file', id, { taken: await taken(id) });
  /** What a founder's page says of a payout, and what they say of it. */
  const failing = async (batchId: string, payoutId: string, more: object = {}) => {
    const payout = (await batchOf(batchId)).payouts.find(({ id }) => id === payoutId);
    return {
      ...{ status: payout?.status, left: payout?.leftAt?.toISOString() ?? null },
      ...{ failure: 'returned', reason: 'Account closed.', newDetails: true, fee: '' },
      ...more,
    };
  };
  /** What they say of one that did arrive, on a page that shows the mark. */
  const arriving = async (batchId: string, payoutId: string, more: object = {}) => {
    const payout = (await batchOf(batchId)).payouts.find(({ id }) => id === payoutId);
    return {
      ...{ failedAt: payout?.failedAt?.toISOString(), reference: 'SP-0031' },
      ...{ reason: 'It is on our statement of March 3.', ...more },
    };
  };
  const audited = (action: string) =>
    db.sql`SELECT actor, entity, after, reason FROM audit_log WHERE action = ${action} ORDER BY id`;

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    founderId = (await issueConsoleInvite(db.sql, { email: 'ada@example.test', now })).userId;
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });
  // Batches are of the whole company, so each test begins without any, and with nobody to pay.
  beforeEach(async () => {
    [now, jobs] = [NOW, []];
    await db.sql.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        TRUNCATE payout_items, payouts, payout_batches, payout_files, payout_profiles, messages,
          audit_log, sessions, webauthn_challenges, passkey_credentials CASCADE
      `;
      await tx`UPDATE creators SET first_payout_at = NULL`;
    });
    passkey = await new SoftPasskey(founderId, ORIGIN).register(app, now);
    const sessions = createSessionStore(app, { clock: () => now });
    cookie = `__Host-sp_session=${(await sessions.signIn({ userId: founderId, method: 'passkey' })).token}`;
  });

  it('take a founder who is signed in with a passkey, and a batch that is there', async () => {
    const digest = 'a'.repeat(64);
    const bodies: Record<Route, object> = {
      refresh: {},
      approve: { digest },
      handOver: { taken: null },
      file: { taken: null },
      paid: { payout: null, reference: 'SP', transfers: 1, cents: '100' },
      failed: {
        ...{ status: 'exported', left: null, failure: 'returned', reason: 'Closed.' },
        ...{ newDetails: true, fee: '' },
      },
      arrived: { failedAt: NOW.toISOString(), reference: 'SP', reason: 'On our statement.' },
      letGo: { reason: 'Real buyers.' },
    };
    const sessions = createSessionStore(app, { clock: () => now });
    const streamerSession = await sessions.signIn({
      userId: (await streamer()).userId,
      method: 'twitch',
    });
    for (const [route, body] of Object.entries(bodies) as [Route, object][]) {
      for (const who of ['', `__Host-sp_session=${streamerSession.token}`]) {
        expect((await post(route, randomUUID(), body, who)).status, route).toBe(401);
      }
      expect((await post(route, 'not-an-id', body)).code, route).toBe('not_found');
      expect((await post(route, randomUUID(), { ...body, more: 1 })).status, route).toBe(400);
    }
    const nothing = async (route: Route) => (await post(route, randomUUID(), bodies[route])).code;
    expect(await nothing('approve')).toBe('not_found');
    expect(await nothing('refresh')).toBe('not_a_draft');
    const signed = async (route: Route) =>
      (await confirmed(route, randomUUID(), bodies[route])).code;
    expect(await signed('handOver')).toBe('taken_meanwhile');
    expect(await signed('file')).toBe('no_file');
    expect(await signed('paid')).toBe('marked_meanwhile');
    expect(await signed('failed')).toBe('changed_meanwhile');
    expect(await signed('arrived')).toBe('changed_meanwhile');
    expect(await signed('letGo')).toBe('no_creator');
    expect(jobs).toEqual([]);
  });

  // Somebody who finds the console signed in can look, and work a draft out again. That is all.
  it('ask for the passkey before each step that sends money, or lets it be sent again', async () => {
    const { by } = await payee();
    const batch = await drafted();
    const without = async (route: Route, id: string, body: object) =>
      expect((await post(route, id, body)).code, route).toBe('passkey_needed');
    await without('approve', batch.id, { digest: batch.digest });
    await without('letGo', by.creatorId, { reason: 'Real buyers.' });
    await confirmed('approve', batch.id, { digest: batch.digest });
    await handOver(batch.id);
    await without('file', batch.id, { taken: null });
    await takeFile(batch.id);
    await without('handOver', batch.id, { taken: await taken(batch.id) });
    const { id = '', amountCents = 0n } = (await batchOf(batch.id)).payouts[0] ?? {};
    const one = { payout: id, reference: 'SP', transfers: 1, cents: amountCents.toString() };
    await without('paid', batch.id, one);
    await without('failed', id, await failing(batch.id, id));
    expect((await batchOf(batch.id)).payouts).toMatchObject([{ status: 'exported' }]);
    await confirmed('failed', id, await failing(batch.id, id));
    await without('arrived', id, await arriving(batch.id, id));
    expect((await batchOf(batch.id)).payouts).toMatchObject([{ status: 'failed' }]);
  });

  it('approve what the founder looked at, once their passkey has signed for it', async () => {
    await payee();
    const { id, digest } = await drafted();
    expect((await post('approve', id, { digest })).status).toBe(428);
    expect((await batchOf(id)).status).toBe('draft');

    expect((await confirmed('approve', id, { digest })).status).toBe(200);
    expect(await batchOf(id)).toMatchObject({ status: 'approved', approvedBy: 'ada@example.test' });
    expect(jobs).toEqual([['payout-export', { batchId: id }]]);
    expect(await audited('payout_batch.approve')).toMatchObject([
      { actor: `founder:${founderId}`, after: { payouts: 1, cents: '3000' } },
    ]);
    expect(await audited('console.passkey.confirm')).toMatchObject([
      { after: { for: 'payout_batch.approve', batch: id, digest } },
    ]);
    expect((await post('approve', id, { digest })).code).toBe('not_a_draft');
  });

  it('approve nothing when it changed since, and say so', async () => {
    const [first, second] = [await payee(), await payee(2000n)];
    const { id, digest } = await drafted();
    // A refund between the look and the passkey: the draft is brought up to date instead.
    await refund({ orderId: first.sales[0]?.orderId ?? '' });
    expect((await confirmed('approve', id, { digest })).code).toBe('changed');
    const after = await batchOf(id);
    expect(after.status).toBe('draft');
    expect(after.payouts.map(({ handle }) => handle)).toHaveLength(1);
    expect(after.payouts[0]?.creatorId).toBe(second.by.creatorId);
    expect(jobs).toEqual([]);
    // Nobody signs for the old figures any more.
    expect((await post('approve', id, { digest })).code).toBe('changed');
    expect((await confirmed('approve', id, { digest: after.digest })).status).toBe(200);
  });

  it('bring a draft up to date for whoever has become payable', async () => {
    const { id } = await drafted();
    expect((await post('refresh', id, {})).json).toEqual({ changed: false });
    await payee();
    expect((await post('refresh', id, {})).json).toEqual({ changed: true });
    expect((await batchOf(id)).payouts).toHaveLength(1);
  });

  it('give the bank file once, and can have it made again', async () => {
    await payee();
    const { id } = await exported();
    const file = await takeFile(id);
    expect(file.json).toMatchObject({
      name: 'streamerpay-payouts-2027-03.csv',
      contentType: expect.stringContaining('text/csv') as string,
      content: expect.stringContaining('Maya Lind') as string,
    });
    expect((await takeFile(id)).code).toBe('no_file');

    // Another founder's page is from before, and says nothing of the first file.
    expect((await confirmed('handOver', id, { taken: null })).code).toBe('taken_meanwhile');
    expect(jobs).toEqual([]);
    expect((await confirmed('handOver', id, { taken: await taken(id) })).status).toBe(200);
    expect(jobs).toEqual([['payout-export', { batchId: id }]]);
    await handOver(id);
    expect((await confirmed('file', id, { taken: null })).code).toBe('taken_meanwhile');
    expect((await takeFile(id)).status).toBe(200);
    expect(await audited('payout_batch.download')).toHaveLength(2);
    expect((await post('file', id, { taken: 'yesterday' })).status).toBe(400);
  });

  it('keep the bank file back while somebody in it is on hold, and say who', async () => {
    const { by } = await payee();
    await payee();
    const { id } = await exported();
    await app.begin((tx) =>
      placeHold(tx, { creatorId: by.creatorId }, { reason: 'suspension', actor: 'system:x', now }),
    );
    const file = await takeFile(id);
    expect([file.status, file.code]).toEqual([409, 'on_hold']);
    const { handle } = (await batchOf(id)).payouts.find(({ heldFor }) => heldFor) ?? {};
    expect((file.json.error as { message?: string }).message).toContain(handle);
  });

  it('nor give it while it would pay for sales that a founder has taken back, and say what to do', async () => {
    const { by, sales } = await payee();
    const { id } = await exported();
    const takeBack = ({ orderId }: { orderId: string }) =>
      takeSalesBack(app, queue, {
        ...{ creatorId: by.creatorId, founderId, reason: 'The bank says so', requestId: 'r', now },
        ...{ orderIds: [orderId], why: 'stolen_card' },
        notice: () => ({ kind: 'review', subject: 'About a sale', body: 'About a sale.' }),
      });
    const [first, second] = sales;
    await takeBack(first ?? { orderId: '' });
    const file = await takeFile(id);
    expect([file.status, file.code]).toEqual([409, 'taken_back']);
    const { handle } = (await batchOf(id)).payouts.find(({ takenBack }) => takenBack) ?? {};
    const says = ({ json }: typeof file) => (json.error as { message?: string }).message;
    expect(says(file)).toBe(
      `A founder took back sales of ${handle}, and the file would still pay them. Take them out of the batch.`,
    );
    // One whose transfer has left before is in no file that somebody can still be taken out of.
    await db.sql`UPDATE payouts SET left_at = ${now} WHERE batch_id = ${id}`;
    await takeBack(second ?? { orderId: '' });
    expect(says(await takeFile(id))).toContain('Mark their transfer as failed, since it was not');
  });

  it('nor give it while it would pay to bank details that did not work', async () => {
    const { by } = await payee();
    const { id } = await exported();
    await db.sql`
      UPDATE payout_profiles SET needs_update_at = ${now} WHERE creator_id = ${by.creatorId}
    `;
    const file = await takeFile(id);
    expect([file.status, file.code]).toEqual([409, 'failed_details']);
    const { handle } = (await batchOf(id)).payouts[0] ?? {};
    expect((file.json.error as { message?: string }).message).toContain(handle);
    expect((await batchOf(id)).fileUntil).not.toBeNull();
  });

  it('mark the transfers that the founder saw, under the bank’s reference', async () => {
    await payee();
    await payee(2000n);
    const { id, payouts } = await exported();
    const [larger, smaller] = payouts;
    const early = { payout: null, reference: 'SP-0031', transfers: 2, cents: '9000' };
    expect((await confirmed('paid', id, early)).code).toBe('not_left');
    await takeFile(id);
    const all = { payout: null, reference: 'SP-0031', transfers: 2, cents: '9000' };
    for (const wrong of [
      { ...all, reference: ' ' },
      { ...all, reference: 'SP\u00070031' },
      { ...all, cents: '-9000' },
      { ...all, transfers: 0 },
    ]) {
      expect((await post('paid', id, wrong)).status).toBe(400);
    }

    const one = { payout: larger?.id, reference: 'SP-0030', transfers: 1, cents: '6000' };
    expect((await confirmed('paid', id, one)).status).toBe(200);
    // Two were open when they looked at the page, and one is by now.
    expect((await confirmed('paid', id, all)).code).toBe('marked_meanwhile');
    expect((await confirmed('paid', id, { ...all, transfers: 1, cents: '3000' })).status).toBe(200);
    const batch = await batchOf(id);
    expect(batch.status).toBe('closed');
    expect(batch.payouts.map(({ status, bankReference }) => [status, bankReference])).toEqual([
      ['paid', 'SP-0030'],
      ['paid', 'SP-0031'],
    ]);
    expect(jobs.map(([name]) => name)).toEqual(['message-send', 'message-send']);
    expect(await audited('payout.paid')).toMatchObject([{ entity: `payout:${larger?.id ?? ''}` }]);
    // There is nobody left to pay, whatever an older page says.
    expect((await confirmed('handOver', id, { taken: await taken(id) })).code).toBe('closed');
    expect((await confirmed('paid', id, all)).code).toBe('marked_meanwhile');
    expect(smaller?.amountCents).toBe(3000n);
  });

  it('mark a payout as failed, with the bank’s words and what it charged us', async () => {
    const { by } = await payee();
    await payee();
    const batch = await exported();
    const { id = '' } = batch.payouts.find(({ creatorId }) => creatorId === by.creatorId) ?? {};
    // Before anybody has the file, no bank can have sent it back.
    expect((await confirmed('failed', id, await failing(batch.id, id))).code).toBe('not_left');
    const before = await failing(batch.id, id, { failure: 'not_sent' });
    await takeFile(batch.id);
    // And a page from then does not take somebody out whose transfer has left since.
    expect((await confirmed('failed', id, before)).code).toBe('changed_meanwhile');
    const failure = await failing(batch.id, id, { fee: '12.50' });
    expect((await post('failed', id, { ...failure, fee: 'ten' })).code).toBe('bad_fee');
    const quoted = { ...failure, reason: 'Account SE45 5000 0000 0583 9825 7466 is closed.' };
    expect((await post('failed', id, quoted)).code).toBe('names_account');
    expect((await confirmed('failed', id, failure)).status).toBe(200);
    expect((await confirmed('failed', id, failure)).code).toBe('changed_meanwhile');
    // The bank has the batch for sure now: no other file of it.
    expect((await confirmed('handOver', batch.id, { taken: await taken(batch.id) })).code).toBe(
      'not_open',
    );
    const [cost] = await db.sql`
      SELECT line, amount_cents::text AS cents FROM ledger_entries
      WHERE account_type = 'company_cost' ORDER BY created_at DESC LIMIT 1
    `;
    expect(cost).toEqual({ line: 'bank_return_fee', cents: '-1250' });
    const [notice] = await db.sql<{ body: string }[]>`
      SELECT body FROM account_notices WHERE creator_id = ${by.creatorId}
    `;
    expect(notice?.body).toContain('Account closed.');
    expect(notice?.body).toContain(ORIGIN);
    expect(notice?.body).not.toContain('12.50');
  });

  it('mark one as paid that did arrive, though it was marked as failed', async () => {
    const { by } = await payee();
    const batch = await exported();
    const { id = '' } = batch.payouts[0] ?? {};
    await takeFile(batch.id);
    await confirmed('failed', id, await failing(batch.id, id, { fee: '12.50' }));
    const arrived = await arriving(batch.id, id);
    expect((await post('arrived', id, { ...arrived, reference: ' ' })).status).toBe(400);
    expect((await post('arrived', id, { ...arrived, reason: '' })).status).toBe(400);
    const quoted = { ...arrived, reason: 'To SE45 5000 0000 0583 9825 7466, says our bank.' };
    expect((await post('arrived', id, quoted)).code).toBe('names_account');

    // The next batch has the same money, and is approved.
    now = new Date(NOW.getTime() + 31 * DAY);
    const sessions = createSessionStore(app, { clock: () => now });
    cookie = `__Host-sp_session=${(await sessions.signIn({ userId: founderId, method: 'passkey' })).token}`;
    await seedPayee(db.sql, { sealing, accounts }, by.creatorId);
    const april = await drafted();
    expect((await confirmed('approve', april.id, { digest: april.digest })).status).toBe(200);
    const twice = await confirmed('arrived', id, arrived);
    expect([twice.status, twice.code]).toEqual([409, 'paid_again']);
    expect((twice.json.error as { message?: string }).message).toContain('Batch 2027-04 pays');
    const out = await failing(april.id, april.payouts[0]?.id ?? '', { failure: 'not_sent' });
    await confirmed('failed', april.payouts[0]?.id ?? '', { ...out, newDetails: false });

    expect((await confirmed('arrived', id, arrived)).status).toBe(200);
    expect((await batchOf(batch.id)).payouts).toMatchObject([
      { status: 'paid', bankReference: 'SP-0031', failure: null },
    ]);
    expect(await audited('payout.arrived')).toMatchObject([
      { actor: `founder:${founderId}`, entity: `payout:${id}`, reason: arrived.reason },
    ]);
    const [notice] = await db.sql<{ subject: string; body: string }[]>`
      SELECT subject, body FROM account_notices WHERE creator_id = ${by.creatorId}
      ORDER BY id DESC LIMIT 1
    `;
    expect(notice?.subject).toBe('Your March 2027 payout did arrive');
    expect(notice?.body).toContain('SP-0031');
    expect(notice?.body).not.toContain('statement');
    expect((await confirmed('arrived', id, arrived)).code).toBe('changed_meanwhile');
  });

  it('let a first payout go that a founder has checked, with their reason', async () => {
    const { by } = await payee();
    const reason = { reason: 'Looked at all three sales: friends of theirs, all real.' };
    expect((await post('letGo', by.creatorId, {})).status).toBe(400);
    expect((await confirmed('letGo', by.creatorId, reason)).code).toBe('too_early');
    now = new Date(NOW.getTime() + 90 * DAY);
    const sessions = createSessionStore(app, { clock: () => now });
    cookie = `__Host-sp_session=${(await sessions.signIn({ userId: founderId, method: 'passkey' })).token}`;
    expect((await confirmed('letGo', by.creatorId, reason)).status).toBe(200);
    expect((await confirmed('letGo', by.creatorId, reason)).code).toBe('accepted_before');
    expect(await audited('creator.first_payout_by_hand')).toMatchObject([
      { actor: `founder:${founderId}`, entity: `creator:${by.creatorId}`, ...reason },
    ]);
  });
});
