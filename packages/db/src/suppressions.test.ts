import { describe, expect, it } from 'vitest';

import { suppressionReason } from './suppressions';
import { asApp, useMigratedDatabase } from './test-helpers';

describe('suppressions (plan 3.7)', () => {
  const db = useMigratedDatabase();

  it('finds a suppression by the normalized address, as the application', async () => {
    await db.sql`
      INSERT INTO suppressions (email_normalized, reason, source)
      VALUES ('janedoe@gmail.com', 'complaint', 'resend:evt_1'),
             ('quiet@example.test', 'unsubscribe', 'unsubscribe_link')
    `;
    await asApp(db.sql, async (tx) => {
      expect(await suppressionReason(tx, 'Jane.Doe+news@googlemail.com')).toBe('complaint');
      expect(await suppressionReason(tx, 'quiet@example.test')).toBe('unsubscribe');
      expect(await suppressionReason(tx, 'someone@example.test')).toBeNull();
      // Not an address: never mailed.
      expect(await suppressionReason(tx, 'nobody')).toBe('manual');
    });
  });
});
