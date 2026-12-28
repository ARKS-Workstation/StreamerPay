import { randomUUID } from 'node:crypto';

import { generateKeyEntry, parseKeyring } from '@sp/domain';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { announceNews, NEWS_TEMPLATE_ID, tellAboutNews } from './account-news';
import { exportBuyer } from './buyer-export';
import { seedOrder, seedStreamer } from './fixtures';
import { planLicenceEnd } from './licence-cases';
import { sendSupportRequest } from './support';
import { agreeToTerms } from './terms';
import { useMigratedDatabase } from './test-helpers';

const NOW = new Date('2027-12-20T18:00:00Z');
const day = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const keyring = () => parseKeyring(generateKeyEntry(1), { min: 32, max: 32 }, 'SEALING_KEYS');

describe('a buyer’s export of their data (plan 14.1, policy 22.2)', () => {
  const db = useMigratedDatabase();
  const sealing = keyring();
  let app: postgres.Sql;

  beforeAll(() => {
    app = postgres(db.url, {
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app?.end({ timeout: 5 });
  });

  const insert = async (table: string, row: Record<string, unknown>) => {
    const [made] = await db.sql<{ id: string }[]>`
      INSERT INTO ${db.sql(table)} ${db.sql(row as Record<string, string>)} RETURNING *
    `;
    return made?.id ?? '';
  };
  const data = (userId: string) => exportBuyer(app, sealing, { userId, now: NOW });

  it('leaves what is the streamer’s to their own file, for as long as they have that', async () => {
    const { userId, creatorId } = await seedStreamer(db.sql, 'exports_nova');
    await insert('oauth_identities', {
      ...{ user_id: userId, provider: 'twitch', provider_subject: 't-9', scopes: '{}' },
    });
    for (const document of ['creator', 'buyer'] as const) {
      await agreeToTerms(app, { userId, document, version: '1.0', now: day(-1) });
    }
    const seen = async () => {
      const { signIns = [], termsAccepted = [] } = (await data(userId))?.account ?? {};
      return [signIns.map((one) => one.with), termsAccepted.map(({ document }) => document)];
    };
    expect(await seen()).toEqual([[], ['buyer']]);
    await db.sql`UPDATE creators SET status = 'closed' WHERE id = ${creatorId}`;
    expect(await seen()).toEqual([['twitch'], ['creator', 'buyer']]);
  });

  it('has their account, orders, games, devices and messages, and nobody else’s', async () => {
    const maya = await seedStreamer(db.sql, 'exports_maya');
    const bought = await seedOrder(db.sql, {
      ...{ buyer: { email: 'robin@buyer.test' }, code: maya.code, taxCents: 216n, at: day(-20) },
      withdrawal: { consentedAt: day(-20), version: '1.0' },
      deviceHash: 'd'.repeat(64),
      cardFingerprint: 'fpOfRobin',
    });
    const userId = bought.buyerUserId;
    const refunded = await seedOrder(db.sql, {
      ...{ game: 'cozy', buyer: { userId }, status: 'refunded', at: day(-10) },
    });
    const open = await seedOrder(db.sql, {
      ...{ game: 'szr', buyer: { userId }, status: 'created', at: day(-1) },
    });
    // Somebody else, whose rows are of the same kinds.
    const other = await seedOrder(db.sql, { buyer: { email: 'sam@buyer.test' }, at: day(-15) });

    await agreeToTerms(app, { userId, document: 'buyer', version: '1.0', now: day(-20) });
    await insert('oauth_identities', {
      ...{ user_id: userId, provider: 'google', provider_subject: 'g-1', scopes: '{}' },
      created_at: day(-12),
    });
    const release = await insert('releases', {
      ...{ game_id: bought.gameId, platform: 'windows', channel: 'stable', version: '1.2.0' },
      ...{ manifest_seq: 1, required: false, min_supported: '1.0.0', size_bytes: 10 },
      ...{ sha256: 'a'.repeat(64), object_key: 'builds/horror.zip', key_id: 'release-1' },
      ...{ manifest: 'x', signature: 'x' },
    });
    for (const { entitlementId, buyerUserId } of [bought, other]) {
      await insert('downloads', {
        ...{ entitlement_id: entitlementId, release_id: release, created_at: day(-14) },
      });
      const install_id = randomUUID();
      await insert('devices', {
        ...{ install_id, user_id: buyerUserId, game_id: bought.gameId, platform: 'windows' },
        ...{ entitlement_id: entitlementId, first_seen: day(-14), last_seen: day(-2) },
        device_name: buyerUserId === userId ? 'Attic PC' : 'Sam’s PC',
      });
      await insert('play_sessions', {
        ...{ session_id: randomUUID(), entitlement_id: entitlementId, install_id },
        ...{ version: '1.2.0', platform: 'windows' },
        covered: '{[29600100,29600130),[29600200,29600205)}',
        started_at: day(-14),
      });
      await sendSupportRequest(
        app,
        sealing,
        {
          ...{ userId: buyerUserId, topic: 'activation', about: null, withDetails: false },
          ...{ text: `Hello from ${buyerUserId}`, key: randomUUID() },
        },
        day(-3),
      );
    }
    await db.sql`UPDATE entitlements SET earlier_minutes = 60 WHERE id = ${bought.entitlementId}`;
    for (const { orderId, email } of [
      { orderId: bought.orderId, email: 'robin@buyer.test' },
      { orderId: other.orderId, email: 'sam@buyer.test' },
    ]) {
      await insert('messages', {
        ...{ recipient: email, order_id: orderId, kind: 'service', template_id: 'receipt' },
        ...{ idempotency_key: `receipt:${orderId}`, sent_at: day(-20) },
      });
    }

    const file = await data(userId);
    if (!file) throw new Error('no file');
    expect(file.account).toEqual({
      ...{ email: 'robin@buyer.test', since: expect.any(Date) },
      signIns: [{ with: 'google', id: 'g-1', since: day(-12) }],
      termsAccepted: [{ document: 'buyer', version: '1.0', at: day(-20) }],
      emailChoices: { stopped: null, lead_mail: null, nudges: null, recaps: null },
    });
    const same = {
      ...{ currency: 'USD', disputes: [], paidAgain: [] },
      agreedTo: { buyerTerms: '1.0', refundPolicy: '1.0', gameLicence: '1.0' },
      taxedIn: { country: null, state: null },
    };
    expect(file.orders).toEqual([
      {
        ...{ ...same, id: bought.orderId, game: 'Horror game', status: 'paid', refunds: [] },
        ...{ placedAt: day(-20), paidAt: day(-20), code: maya.code, gaveUpWithdrawalAt: day(-20) },
        ...{ listPrice: '29.99', discount: '3.00', price: '26.99', tax: '2.16', total: '29.15' },
      },
      {
        ...{ ...same, id: refunded.orderId, game: 'Cozy platformer', status: 'refunded' },
        ...{ placedAt: day(-10), paidAt: day(-10), code: null, gaveUpWithdrawalAt: null },
        ...{ listPrice: '9.99', discount: '0.00', price: '9.99', tax: '0.00', total: '9.99' },
        refunds: [{ amount: '9.99', status: 'succeeded', cause: 'asked', at: day(-10) }],
      },
      {
        ...{ ...same, id: open.orderId, game: 'SZR racing', status: 'created', refunds: [] },
        ...{ placedAt: day(-1), paidAt: null, code: null, gaveUpWithdrawalAt: null },
        ...{ listPrice: '12.99', discount: '0.00', price: '12.99', tax: null, total: null },
      },
    ]);
    expect(file.games).toEqual([
      {
        ...{ game: 'Horror game', kind: 'purchase', since: day(-20), status: 'active' },
        ...{ endedAt: null, minutesPlayed: 95 },
        downloads: [{ version: '1.2.0', platform: 'windows', at: day(-14) }],
        devices: [
          {
            ...{ name: 'Attic PC', platform: 'windows', activatedAt: day(-14) },
            ...{ lastSeenAt: day(-2), removedAt: null },
          },
        ],
      },
      {
        ...{ game: 'Cozy platformer', kind: 'purchase', since: day(-10), status: 'revoked' },
        ...{ endedAt: day(-10), minutesPlayed: 0, downloads: [], devices: [] },
      },
    ]);
    expect(file.support).toEqual([
      {
        ...{ reference: expect.any(String), about: 'activation', game: null, order: null },
        messages: [{ at: day(-3), by: 'buyer', subject: null, text: `Hello from ${userId}` }],
      },
    ]);
    expect(file.emails).toEqual([
      { sentAt: day(-20), to: 'robin@buyer.test', template: 'receipt' },
    ]);

    // Nothing of what the policy leaves out, and nobody else.
    const text = JSON.stringify(file);
    for (const left of ['d'.repeat(64), 'fpOfRobin', maya.creatorId, 'Sam', other.orderId]) {
      expect(text).not.toContain(left);
    }
  });

  it('has the disputes and the second payments of an order', async () => {
    const order = await seedOrder(db.sql, { status: 'disputed', at: day(-9) });
    await insert('second_payments', {
      ...{ payment_intent_id: 'pi_again', order_id: order.orderId, charge_id: 'ch_again' },
      ...{ total_cents: 2999, tax_cents: 0, paid_at: day(-8) },
    });
    const file = await data(order.buyerUserId);
    expect(file?.orders).toMatchObject([
      {
        disputes: [{ amount: '29.99', status: 'needs_response', at: day(-9) }],
        paidAgain: [{ total: '29.99', at: day(-8) }],
      },
    ]);
    expect(file?.games).toMatchObject([{ status: 'suspended' }]);
  });

  it('has the cases about their licences, and what we told everybody', async () => {
    const order = await seedOrder(db.sql, { buyer: { email: 'eva@buyer.test' }, at: day(-20) });
    const { userId: founderId } = await seedStreamer(db.sql, 'exports_f');
    await db.sql`INSERT INTO founders (user_id) VALUES (${founderId})`;
    const queue = { send: async () => randomUUID() };
    await planLicenceEnd(app, {
      ...{ licenceId: order.entitlementId ?? '', founderId, reason: 'Seen on a forum' },
      ...{ signature: 'Ada', breach: 'copies', pause: true, now: day(-4) },
      ...{ queue, sealing, requestId: 'req-1' },
      letter: () => ({ subject: 'It ends', body: 'And why.' }),
    });
    const words = { subject: 'Our Privacy Policy changes', body: 'A new company.' };
    const startsOn = day(40).toISOString().slice(0, 10);
    const by = { founderId, reason: 'The lawyer approved it', now: day(-3) };
    await announceNews(app, { about: 'privacy', version: '2.0.0', startsOn, words }, by);
    await tellAboutNews(app, queue, { limit: 100, requestId: 'req-2', now: day(-3) });
    await db.sql`
      UPDATE messages SET sent_at = ${day(-2)} WHERE news_user_id = ${order.buyerUserId}
    `;
    const file = await data(order.buyerUserId);
    expect(file?.licenceCases).toEqual([
      {
        ...{ game: 'Horror game', clause: '14.1 (a)', toldAt: day(-4), pausedAt: day(-4) },
        ...{ endsOn: expect.any(Date), endedAt: null, outcome: null },
      },
    ]);
    expect(file?.emails).toEqual([
      { sentAt: day(-2), to: 'eva@buyer.test', template: NEWS_TEMPLATE_ID },
    ]);
    // What a founder noted for us, and who it was, is not theirs.
    expect(JSON.stringify(file)).not.toMatch(/Seen on a forum|exports_f/);
    expect((await data(founderId))?.licenceCases).toEqual([]);
  });

  it('works for an account with nothing in it, and is gone with a deleted one', async () => {
    const userId = await insert('users', {
      ...{ email: 'new@buyer.test', email_normalized: 'new@buyer.test' },
    });
    expect(await data(userId)).toMatchObject({ orders: [], games: [], support: [], emails: [] });
    await db.sql`UPDATE users SET deleted_at = now() WHERE id = ${userId}`;
    expect(await data(userId)).toBeNull();
    expect(await data(randomUUID())).toBeNull();
  });

  it('leaves out what was sealed with a key that we no longer have, and keeps the rest', async () => {
    const order = await seedOrder(db.sql, { at: day(-5) });
    await sendSupportRequest(
      app,
      keyring(),
      {
        ...{ userId: order.buyerUserId, topic: 'refunds', about: null, withDetails: false },
        ...{ text: 'Sealed long ago', key: randomUUID() },
      },
      day(-4),
    );
    const file = await data(order.buyerUserId);
    expect(file?.orders).toHaveLength(1);
    expect(file?.support[0]?.messages).toEqual([
      { at: day(-4), by: 'buyer', subject: null, text: null },
    ]);
  });
});
