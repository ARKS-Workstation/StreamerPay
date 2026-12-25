import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { asApp, seedCreator, seedPaidOrder, useMigratedDatabase } from './test-helpers';

describe('monitoring, support and ops (plan 4.1, 3.8, 9.5, 9.7, 10, 13, 14.2)', () => {
  const db = useMigratedDatabase();
  const hash = () => randomUUID().replaceAll('-', '').padEnd(64, '0');

  describe('notify-me sign-ups (9.5)', () => {
    const signup = async (game: string, email: string, codeId: string | null) => {
      const [row] = await db.sql<{ id: string }[]>`
        INSERT INTO notify_signups (game_id, email, email_normalized, creator_code_id,
                                    confirm_token_hash, consent_version)
        SELECT id, ${email}, ${email}, ${codeId}, ${hash()}, 1 FROM games WHERE slug = ${game}
        RETURNING id
      `;
      return row?.id ?? '';
    };
    const confirm = (id: string) =>
      db.sql`UPDATE notify_signups SET confirmed_at = now() WHERE id = ${id}`;

    it('keeps one confirmed sign-up per game and email, and the first one keeps the credit', async () => {
      const a = await seedPaidOrder(db.sql, 'notify_a');
      const b = await seedPaidOrder(db.sql, 'notify_b');
      const first = await signup('horror', 'viewer@example.test', a.codeId);
      const second = await signup('horror', 'viewer@example.test', b.codeId);
      await confirm(first);
      await expect(confirm(second)).rejects.toThrow(/notify_signups_one_confirmed/);
      // Another game, or an unconfirmed duplicate, is fine.
      await confirm(await signup('cozy', 'viewer@example.test', b.codeId));
      await expect(
        db.sql`UPDATE notify_signups SET creator_code_id = ${b.codeId} WHERE id = ${first}`,
      ).rejects.toThrow(/a confirmed sign-up keeps its game, address, credit, consent/);
    });
  });

  it('keeps one live overlay token per creator, stored only hashed', async () => {
    const { creatorId } = await seedCreator(db.sql, 'overlay');
    const token = () =>
      db.sql`
        INSERT INTO overlay_tokens (creator_id, token_hash, key_version)
        VALUES (${creatorId}, ${hash()}, 1)
      `;
    await token();
    await expect(token()).rejects.toThrow(/overlay_tokens_one_live/);
    await db.sql`UPDATE overlay_tokens SET revoked_at = now() WHERE creator_id = ${creatorId}`;
    await token();
    await expect(
      db.sql`
        INSERT INTO overlay_tokens (creator_id, token_hash, key_version)
        VALUES (${creatorId}, 'plain-token', 1)
      `,
    ).rejects.toThrow(/overlay_tokens_token_hash_check/);
  });

  it('seeds the kill switches, which the application cannot add, remove or flip on its own', async () => {
    const rows = await db.sql<
      { name: string; is_on: boolean }[]
    >`SELECT name, is_on FROM runtime_switches ORDER BY name`;
    expect(rows.map((r) => r.name)).toEqual([
      'agent_nudges',
      'assistant',
      'checkout:cozy',
      'checkout:horror',
      'checkout:szr',
      'lead_waves',
      'overlay_alerts',
      'payout_drafting',
      'signups_open',
      'status_banner',
    ]);
    // The banner starts hidden and sign-ups closed (0032); every kill switch starts running.
    expect(rows.filter((r) => !r.is_on).map((r) => r.name)).toEqual([
      'signups_open',
      'status_banner',
    ]);
    // Flipping one is a founder's audited change (0018, switches.test.ts), never a bare update.
    await expect(
      asApp(
        db.sql,
        (tx) =>
          tx`UPDATE runtime_switches SET is_on = false, changed_at = now() WHERE name = 'lead_waves'`,
      ),
    ).rejects.toThrow(/only an owner changes a switch/);
    await expect(
      asApp(db.sql, (tx) => tx`INSERT INTO runtime_switches (name) VALUES ('something_new')`),
    ).rejects.toThrow(/permission denied/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM runtime_switches`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(
      asApp(
        db.sql,
        (tx) => tx`UPDATE runtime_switches SET name = 'renamed' WHERE name = 'lead_waves'`,
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it('stores IP addresses only as keyed hashes with their key version', async () => {
    const { userId } = await seedCreator(db.sql, 'sightings');
    await expect(
      db.sql`INSERT INTO account_sightings (user_id, kind, value_hash) VALUES (${userId}, 'ip', ${hash()})`,
    ).rejects.toThrow(/account_sightings_check/);
    await expect(
      db.sql`INSERT INTO account_sightings (user_id, kind, value_hash, key_version) VALUES (${userId}, 'ip', '203.0.113.7', 1)`,
    ).rejects.toThrow(/account_sightings_value_hash_check/);
    await db.sql`INSERT INTO account_sightings (user_id, kind, value_hash, key_version) VALUES (${userId}, 'ip', ${hash()}, 1)`;
    await db.sql`INSERT INTO account_sightings (user_id, kind, value_hash) VALUES (${userId}, 'device', ${hash()})`;
  });

  it('counts chat-bot hits per whole minute', async () => {
    const f = await seedPaidOrder(db.sql, 'hits');
    await expect(
      db.sql`INSERT INTO command_hits (code_id, command, minute, count, verified) VALUES (${f.codeId}, 'game', '2027-01-01T10:00:30Z', 1, true)`,
    ).rejects.toThrow(/command_hits_minute_check/);
    await db.sql`INSERT INTO command_hits (code_id, command, minute, count, verified) VALUES (${f.codeId}, 'game', '2027-01-01T10:00:00Z', 3, true)`;
  });

  it('resolves founder queue items with a person, or by their default rule', async () => {
    // Who may decide, when a rule does and the audit row each needs: founder-queue.test.ts (0060).
    const [item] = await db.sql<{ id: string }[]>`
      INSERT INTO founder_queue_items (kind, subject, evidence, default_action, default_at)
      VALUES ('review_refund', 'refund:re_1', '{"minutes_played": 140}', 'approve', now() + interval '2 days')
      RETURNING id
    `;
    await expect(
      db.sql`UPDATE founder_queue_items SET status = 'resolved', resolved_at = now(), resolution = 'approved' WHERE id = ${item?.id ?? ''}`,
    ).rejects.toThrow(/only a founder decides a queue item/);
    await expect(
      db.sql`INSERT INTO founder_queue_items (kind, subject, status) VALUES ('alert', 'alert:x', 'resolved')`,
    ).rejects.toThrow(/founder_queue_items_check/);
    await expect(
      db.sql`INSERT INTO founder_queue_items (kind, subject, default_action) VALUES ('alert', 'alert:x', 'approve')`,
    ).rejects.toThrow(/founder_queue_items_check/);
    await expect(asApp(db.sql, (tx) => tx`DELETE FROM founder_queue_items`)).rejects.toThrow(
      /permission denied/,
    );
  });
});
