import { randomUUID } from 'node:crypto';

import { withAdmin } from './db';

const DAY = 86_400_000;

/** Waves of first emails: when, to how many, and how many engaged in 72 hours and in 14 days. */
const WAVES = [
  { daysAgo: 38, leads: 140, fast: 8, engaged: 13 },
  { daysAgo: 24, leads: 160, fast: 11, engaged: 17 },
  // Its 72 hours are over, and its 14 days are not.
  { daysAgo: 10, leads: 120, fast: 6, engaged: 6 },
] as const;

/** Streamers who went live in a month, and the credited sales in it. */
const MONTHS = [
  { back: 0, streamers: 5, sales: 3 },
  { back: 1, streamers: 9, sales: 21 },
  { back: 3, streamers: 4, sales: 0 },
] as const;

/** Streamers who became active together, long before anybody else in these checks did. */
const ACTIVE = { daysAgo: 100, streamers: 5, withSignUp: 3 } as const;
/** Streamers with a first sale together, and those of them who sold again in time. */
const FIRST_SALE = { daysAgo: 130, streamers: 4, again: 1 } as const;

/**
 * Gives the console something to count (plan 11.8) while `look` runs, and takes it away again:
 * otherwise the leads page would list it, and other checks would count it.
 */
export async function withMetrics<T>(look: () => Promise<T>): Promise<T> {
  const run = randomUUID().slice(0, 8);
  const batch = randomUUID();
  const now = new Date();
  const sent = WAVES.flatMap(({ daysAgo, leads, fast, engaged }) =>
    Array.from({ length: leads }, (_, n) => {
      const at = new Date(now.getTime() - daysAgo * DAY);
      const after = n < fast ? 1 : n < engaged ? 9 : null;
      const engagedAt = after === null ? null : new Date(at.getTime() + after * DAY);
      return { id: randomUUID(), email: `${run}.${daysAgo}.${n}@example.test`, at, engagedAt };
    }),
  );
  const people = Array.from({ length: 9 }, (_, n) => ({
    userId: randomUUID(),
    creatorId: randomUUID(),
    name: `${run}_${n}`,
  }));
  const [seller] = people;
  // Nobody buys a game twice, so each sale has a buyer of its own.
  const buyers = MONTHS.flatMap(({ back, sales }) =>
    Array.from({ length: sales }, (_, n) => ({
      ...{ back, userId: randomUUID(), name: `${run}_buyer_${back}_${n}` },
    })),
  );
  const code = randomUUID();
  await withAdmin((sql) =>
    sql.begin(async (tx) => {
      await tx`INSERT INTO leads ${tx(
        sent.map(({ id, email }) => ({
          id,
          email,
          email_normalized: email,
          import_batch_id: batch,
          mx_ok: true,
          status: 'in_sequence',
        })),
      )}`;
      await tx`INSERT INTO messages ${tx(
        sent.map(({ id, email, at }) => ({
          recipient: email,
          lead_id: id,
          kind: 'sequence',
          sequence_step: 1,
          template_id: 'lead.e1',
          idempotency_key: `sequence:${id}:1`,
          sent_at: at,
        })),
      )}`;
      await tx`INSERT INTO funnel_events ${tx(
        sent.flatMap(({ id, engagedAt }) =>
          engagedAt
            ? [
                {
                  subject_id: id,
                  event: 'lead.engaged',
                  occurred_at: engagedAt,
                  source: 'oauth_callback',
                },
              ]
            : [],
        ),
      )}`;
      await tx`INSERT INTO users ${tx(
        [...people, ...buyers].map(({ userId, name }) => ({
          id: userId,
          email: `${name}@example.test`,
          email_normalized: `${name}@example.test`,
        })),
      )}`;
      await tx`INSERT INTO creators ${tx(
        people.map(({ userId, creatorId, name }) => ({
          id: creatorId,
          user_id: userId,
          handle: name,
        })),
      )}`;
      // An account is as old as its row, unless it is changed after.
      await tx`
        UPDATE creators SET created_at = ${new Date(now.getTime() - 200 * DAY)}
        WHERE id = ANY (${people.map(({ creatorId }) => creatorId)}::uuid[])
      `;
      await tx`
        INSERT INTO creator_codes (id, code, creator_id, is_primary)
        VALUES (${code}, ${`M${run.toUpperCase()}`}, ${seller?.creatorId ?? ''}, true)
      `;
      const event = (name: string, creators: typeof people, daysAgo: number) =>
        creators.map(({ creatorId }) => ({
          ...{ subject_id: creatorId, event: name, source: 'test' },
          occurred_at: new Date(now.getTime() - daysAgo * DAY),
        }));
      await tx`INSERT INTO funnel_events ${tx([
        ...event('creator.activated', people.slice(0, ACTIVE.streamers), ACTIVE.daysAgo),
        ...event('creator.first_sale', people.slice(0, FIRST_SALE.streamers), FIRST_SALE.daysAgo),
        ...event('creator.repeat_seller', people.slice(0, FIRST_SALE.again), 100),
      ])}`;
      for (const [n, { creatorId, name }] of people.slice(0, ACTIVE.withSignUp).entries()) {
        const confirmedAt = new Date(now.getTime() - (ACTIVE.daysAgo - 3) * DAY);
        await tx`
          WITH own AS (
            INSERT INTO creator_codes (code, creator_id)
            VALUES (${`S${run.toUpperCase()}${n}`}, ${creatorId}) RETURNING id
          )
          INSERT INTO notify_signups (email, email_normalized, game_id, creator_code_id,
                                      confirm_token_hash, consent_version, confirmed_at)
          SELECT ${`fan.${name}@example.test`}, ${`fan.${name}@example.test`}, g.id, own.id,
                 ${`${randomUUID()}${randomUUID()}`.replaceAll('-', '')}, 1, ${confirmedAt}
          FROM own CROSS JOIN games g WHERE g.slug = 'horror'
        `;
      }
      for (const { back, streamers } of MONTHS) {
        // Its first hour: the month that runs may have only just begun.
        const at = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
        await tx`
          INSERT INTO streams (creator_id, platform, platform_channel_id, platform_stream_id,
                               started_at, evidence)
          SELECT id, 'twitch', id::text, 'metrics-' || id || ${`-${back}`}, ${at}, '{}'
          FROM unnest(${people.slice(0, streamers).map((one) => one.creatorId)}::uuid[]) AS id
        `;
        await tx`
          INSERT INTO orders (buyer_user_id, game_id, creator_code_id, code_source, status,
                              list_price_cents, discount_cents, price_cents, snapshot, tax_cents,
                              total_cents, fee_cents, n_cents, attribution, paid_at)
          SELECT buyer, (SELECT id FROM games WHERE slug = 'horror'), ${code},
                 'link', 'paid', 2999, 300, 2699, '{}', 0, 2699, 159, 2540, 'credited', ${at}
          FROM unnest(${buyers.filter((one) => one.back === back).map(({ userId }) => userId)}::uuid[])
            AS buyer
        `;
      }
    }),
  );
  try {
    return await look();
  } finally {
    await withAdmin((sql) =>
      sql.begin(async (tx) => {
        // Some of these lines are for good, as far as the application goes.
        await tx`SET LOCAL session_replication_role = replica`;
        const leads = sent.map(({ id }) => id);
        await tx`DELETE FROM funnel_events WHERE subject_id = ANY (${leads}::uuid[])`;
        await tx`DELETE FROM messages WHERE lead_id = ANY (${leads}::uuid[])`;
        await tx`DELETE FROM leads WHERE import_batch_id = ${batch}`;
        await tx`DELETE FROM orders WHERE creator_code_id = ${code}`;
        const creators = people.map(({ creatorId }) => creatorId);
        await tx`DELETE FROM funnel_events WHERE subject_id = ANY (${creators}::uuid[])`;
        await tx`
          DELETE FROM notify_signups WHERE creator_code_id IN (
            SELECT id FROM creator_codes WHERE creator_id = ANY (${creators}::uuid[])
          )
        `;
        await tx`DELETE FROM creator_codes WHERE creator_id = ANY (${creators}::uuid[])`;
        await tx`DELETE FROM streams WHERE creator_id = ANY (${creators}::uuid[])`;
        await tx`DELETE FROM creators WHERE id = ANY (${creators}::uuid[])`;
        const users = [...people, ...buyers].map(({ userId }) => userId);
        await tx`DELETE FROM users WHERE id = ANY (${users}::uuid[])`;
      }),
    );
  }
}
