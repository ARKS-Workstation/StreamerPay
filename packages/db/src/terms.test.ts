import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { agreedVersions, agreeToTerms, lastAgreed } from './terms';
import { useMigratedDatabase } from './test-helpers';

describe('agreeing to a text (plan 9.1, T52)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  beforeAll(() => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  async function user(email: string): Promise<string> {
    const [row] = await db.sql<{ id: string }[]>`
      INSERT INTO users (email, email_normalized) VALUES (${email}, ${email}) RETURNING id
    `;
    return row?.id ?? '';
  }

  it('keeps each version once, with the time it was first agreed to', async () => {
    const userId = await user('agrees@example.test');
    const at = (day: number) => new Date(Date.UTC(2027, 0, day));
    const agree = (version: string, day: number) =>
      agreeToTerms(app, { userId, document: 'creator', version, now: at(day) });
    expect(await agreedVersions(app, userId, 'creator')).toEqual([]);
    expect(await lastAgreed(app, userId, 'creator')).toBeNull();
    expect(await agree('1.0', 1)).toBe(true);
    // The same press twice, or going back to the page.
    expect(await Promise.all([agree('1.0', 2), agree('1.0', 3)])).toEqual([false, false]);
    expect(await agree('1.1', 40)).toBe(true);
    expect(await agreedVersions(app, userId, 'creator')).toEqual(['1.0', '1.1']);
    expect(await lastAgreed(app, userId, 'creator')).toEqual({ version: '1.1', at: at(40) });
    const [first] = await db.sql`
      SELECT accepted_at FROM terms_acceptances WHERE user_id = ${userId} AND version = '1.0'
    `;
    expect(first).toEqual({ accepted_at: at(1) });
    // Another person, or another text, is another agreement.
    expect(await agreedVersions(app, userId, 'privacy')).toEqual([]);
    expect(await agreedVersions(app, await user('other@example.test'), 'creator')).toEqual([]);
  });
});
