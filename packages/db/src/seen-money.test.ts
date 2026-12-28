import { describe, expect, it } from 'vitest';

import { dashboardSettings, DASHBOARD_DEFAULTS, saveDashboardSetting } from './dashboard-settings';
import { seedStreamer } from './fixtures';
import { saveSeenMoney, seenMoney, type SeenMoney } from './seen-money';
import { asApp, useMigratedDatabase } from './test-helpers';

const NOTHING: SeenMoney = {
  ...{ clearedCents: null, pendingCents: null, reservedCents: null, bar: null },
};

describe('what a streamer last saw of their money (design 6.2; Cookie Notice 4.2)', () => {
  const db = useMigratedDatabase();
  let made = 0;
  const streamer = async () => (await seedStreamer(db.sql, `seen_${(made += 1)}`)).creatorId;
  /** As the site does both. */
  const save = (creatorId: string, seen: Partial<SeenMoney>) =>
    db.sql.begin(async (tx) => {
      await tx`SET LOCAL ROLE sp_app`;
      await saveSeenMoney(tx, creatorId, { ...NOTHING, ...seen });
    });
  const read = (creatorId: string) => asApp(db.sql, (tx) => seenMoney(tx, creatorId));

  it('is nothing before they have seen any', async () => {
    const maya = await streamer();
    expect(await read(maya)).toEqual(NOTHING);
    await db.sql`INSERT INTO dashboard_settings (creator_id) VALUES (${maya})`;
    expect(await read(maya)).toEqual(NOTHING);
  });

  it('is what was on their screen, and what was not stays as they saw it before', async () => {
    const [maya, alex] = [await streamer(), await streamer()];
    const zero = { clearedCents: 0n, pendingCents: 0n, reservedCents: 0n };
    await save(maya, { ...zero, bar: { cleared: 0, total: 0 } });
    expect(await read(maya)).toEqual({ ...zero, bar: { cleared: 0, total: 0 } });
    // The bar alone, as with streamer-safe mode on.
    await save(maya, { bar: { cleared: 30, total: 121 } });
    expect(await read(maya)).toEqual({ ...zero, bar: { cleared: 30, total: 121 } });
    // More cents than a number holds, and less than last time.
    await save(maya, { clearedCents: 9_007_199_254_740_993n, reservedCents: 1n });
    await save(maya, { pendingCents: 762n });
    expect(await read(maya)).toEqual({
      ...{ clearedCents: 9_007_199_254_740_993n, pendingCents: 762n, reservedCents: 1n },
      bar: { cleared: 30, total: 121 },
    });
    await save(maya, { clearedCents: 0n });
    expect((await read(maya)).clearedCents).toBe(0n);
    expect(await read(alex)).toEqual(NOTHING);
  });

  it('changes nothing that they have set, and what they set leaves it alone', async () => {
    const maya = await streamer();
    await save(maya, { pendingCents: 762n });
    expect(await dashboardSettings(db.sql, maya)).toEqual(DASHBOARD_DEFAULTS);
    const at = new Date('2027-03-10T12:00:00Z');
    await saveDashboardSetting(db.sql, maya, 'shortcuts', false, at);
    await save(maya, { pendingCents: 900n });
    expect(await dashboardSettings(db.sql, maya)).toEqual({
      ...DASHBOARD_DEFAULTS,
      shortcuts: false,
    });
    expect((await read(maya)).pendingCents).toBe(900n);
    const [row] = await db.sql<{ at: Date }[]>`
      SELECT updated_at AS at FROM dashboard_settings WHERE creator_id = ${maya}
    `;
    expect(row?.at).toEqual(at);
  });

  it('is never below zero, and never half a bar', async () => {
    const maya = await streamer();
    await expect(save(maya, { clearedCents: -1n })).rejects.toThrow(/seen_cleared_cents/);
    await expect(save(maya, { bar: { cleared: -1, total: 0 } })).rejects.toThrow(/seen_bar/);
    await expect(
      db.sql`INSERT INTO dashboard_settings (creator_id, seen_bar_total) VALUES (${maya}, 1)`,
    ).rejects.toThrow(/dashboard_settings_seen_bar/);
  });
});
