import { randomUUID } from 'node:crypto';

import { approvedSequenceVariants, approveVariant, issueConsoleInvite, migrate } from '@sp/db';
import { createLogger } from '@sp/domain';
import { DATABASE_HOOK_TIMEOUT_MS, useTestDatabase } from '@sp/testing';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { JobContext } from './jobs';
import { pickVariant, usableVariants } from './sequence';
import { variantHarmJob } from './variants';

describe('the wordings of a step (plan 11.6, P25)', () => {
  const db = useTestDatabase();
  const NOW = new Date('2027-03-10T12:41:00Z');
  const LAST_WEEK = new Date('2027-03-03T12:00:00Z');
  let app: postgres.Sql;
  let founderId = '';

  beforeAll(async () => {
    await migrate(db.url);
    app = postgres(db.url, {
      max: 3,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      email: 'ada@example.test',
      now: LAST_WEEK,
    }));
  }, DATABASE_HOOK_TIMEOUT_MS);
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const wording = async (step: string, subject: string, body = 'First.\n\nSecond.') => {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO message_variants (step, slot, subject_template, preheader_template, body_template)
      VALUES (${step}, 1, ${subject}, 'A line.', ${body}) RETURNING id
    `;
    const change = { founderId, signature: 'Ada', reason: 'Reads well', now: LAST_WEEK };
    const read = { subject, preheader: 'A line.', body };
    return (await approveVariant(app, row?.id ?? '', read, change)).id;
  };
  /** Emails with a wording, after `left` of which people unsubscribed. */
  const send = (
    variantId: string,
    sends: number,
    { left = 0, at = LAST_WEEK }: { left?: number; at?: Date } = {},
  ) =>
    db.sql`
      WITH people AS (
        INSERT INTO leads (email, email_normalized, import_batch_id, mx_ok)
        SELECT address, address, gen_random_uuid(), true
        FROM (SELECT gen_random_uuid()::text || '@example.test' AS address
              FROM generate_series(1, ${sends})) AS made
        RETURNING id, email
      ), sent AS (
        INSERT INTO messages (recipient, lead_id, kind, sequence_step, template_id, variant_id,
                              idempotency_key, sent_at, created_at)
        SELECT email, id, 'sequence', 1, 'e1', ${variantId}, 'test:' || id::text, ${at}, ${at}
        FROM people RETURNING id
      )
      INSERT INTO message_reactions (message_id, reaction, at)
      SELECT id, 'unsubscribed', ${at}::timestamptz FROM sent LIMIT ${left}
    `;

  it('take equal turns, all three, from when the newest was approved', async () => {
    // One is far ahead by the time the others come.
    const first = await wording('turns', 'First');
    await send(first, 40, { at: new Date('2027-03-01T12:00:00Z') });
    const dated = await wording('turns', 'Dated', 'You wrote to us on {{form_date}}.\n\nMore.');
    const third = await wording('turns', 'Third');
    const turns: string[] = [];
    const next = async (formDate: string | null) => {
      const approved = await app.begin((tx) => approvedSequenceVariants(tx, ['turns']));
      const pick = pickVariant(usableVariants(approved), { formDate });
      if (!pick) throw new Error('no wording fits');
      await send(pick.id, 1);
      turns.push(pick.id);
    };
    for (let i = 0; i < 6; i += 1) await next('2026-05-01');
    expect(turns).toEqual([first, dated, third, first, dated, third]);
    // Whoever left no date gets one that does not quote it, and that one catches up.
    await next(null);
    await next(null);
    for (let i = 0; i < 4; i += 1) await next('2026-05-01');
    expect(turns.slice(6)).toEqual([first, third, dated, first, dated, third]);
    expect([first, dated, third].map((id) => turns.filter((t) => t === id).length)).toEqual([
      4, 4, 4,
    ]);
  });

  it('go to the founders when they do harm, every hour, with no word of theirs in the log', async () => {
    const [good, bad] = [
      await wording('harm', 'A calm subject'),
      await wording('harm', 'A loud subject'),
    ];
    await send(good, 40);
    await send(bad, 40, { left: 3 });
    const lines: string[] = [];
    const log = createLogger({ level: 'info' }, { write: (line: string) => lines.push(line) });
    const context = { log, requestId: randomUUID() } as unknown as JobContext;
    const job = variantHarmJob(app, () => NOW);
    expect(job).toMatchObject({ name: 'variant-harm', cron: '41 * * * *' });
    await job.handler({} as never, context);
    await job.handler({} as never, context);
    expect(
      await db.sql`SELECT subject, status FROM founder_queue_items WHERE kind = 'variant_harm'`,
    ).toEqual([{ subject: `message_variant:${bad}`, status: 'open' }]);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ level: 40, variants: [bad] });
    expect(lines.join('')).not.toContain('subject');
  });
});
