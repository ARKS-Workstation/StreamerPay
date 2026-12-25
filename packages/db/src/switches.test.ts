import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { withAudit } from './audit';
import { issueConsoleInvite } from './console';
import {
  createSwitchReader,
  listSwitches,
  setStatusBanner,
  setSwitch,
  signupsOpenByDefault,
  storedBanner,
  storedSignups,
  UnknownSwitchError,
} from './switches';
import { useMigratedDatabase } from './test-helpers';

describe('the audit log and kill switches (plan 3.8, 14.2)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let founderId = '';
  let clockMs = Date.parse('2027-08-01T09:00:00Z');
  const tick = (ms = 1000) => {
    clockMs += ms;
    return new Date(clockMs);
  };

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 4,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    ({ userId: founderId } = await issueConsoleInvite(db.sql, {
      email: 'switch.owner@example.test',
      now: new Date(clockMs),
    }));
  });
  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const auditRows = (entity: string) =>
    db.sql<{ actor: string; action: string; before: unknown; after: unknown; reason: string }[]>`
      SELECT actor, action, before, after, reason FROM audit_log WHERE entity = ${entity} ORDER BY at, id
    `;

  describe('withAudit', () => {
    it('writes the change and its audit row, with before and after, in one transaction', async () => {
      const now = tick();
      const result = await withAudit(
        app,
        {
          actor: `founder:${founderId}`,
          action: 'test.rename',
          entity: 'publisher:founding',
          reason: 'Name change',
          now,
        },
        async (tx) => {
          const [before] = await tx<{ name: string }[]>`
            SELECT name FROM publishers WHERE is_group FOR UPDATE
          `;
          await tx`UPDATE publishers SET name = 'Founding group AB' WHERE is_group`;
          return { before, after: { name: 'Founding group AB' }, result: 'renamed' };
        },
      );
      expect(result).toBe('renamed');
      expect(await auditRows('publisher:founding')).toEqual([
        {
          actor: `founder:${founderId}`,
          action: 'test.rename',
          before: { name: 'Founding group' },
          after: { name: 'Founding group AB' },
          reason: 'Name change',
        },
      ]);
    });

    it('leaves no audit row when the change rolls back, and no change when the audit fails', async () => {
      await expect(
        withAudit(
          app,
          { actor: `founder:${founderId}`, action: 'test.fail', entity: 'publisher:failing' },
          async (tx) => {
            await tx`UPDATE publishers SET name = 'Half done' WHERE is_group`;
            throw new Error('the change failed');
          },
        ),
      ).rejects.toThrow('the change failed');
      expect(await auditRows('publisher:failing')).toEqual([]);

      // An audit row the log refuses (a malformed action) undoes the change with it.
      await expect(
        withAudit(
          app,
          { actor: `founder:${founderId}`, action: 'Not An Action', entity: 'publisher:refused' },
          async (tx) => {
            await tx`UPDATE publishers SET name = 'Never saved' WHERE is_group`;
            return { before: null, after: null, result: null };
          },
        ),
      ).rejects.toThrow(/audit_log_action_check/);
      const [publisher] = await db.sql<
        { name: string }[]
      >`SELECT name FROM publishers WHERE is_group`;
      expect(publisher?.name).toBe('Founding group AB');
    });
  });

  describe('kill switches', () => {
    it('are seeded on, with a hidden status banner', async () => {
      const switches = await listSwitches(app);
      expect(switches.map((s) => [s.name, s.isOn])).toEqual([
        ['agent_nudges', true],
        ['assistant', true],
        ['checkout:cozy', true],
        ['checkout:horror', true],
        ['checkout:szr', true],
        ['lead_waves', true],
        ['overlay_alerts', true],
        ['payout_drafting', true],
      ]);
      expect(await storedBanner(app)).toMatchObject({ shown: false, banner: null });
    });

    it('change only by a founder, with a reason, audited', async () => {
      const now = tick();
      const paused = await setSwitch(app, 'lead_waves', false, {
        founderId,
        reason: 'Bounce spike on wave 3',
        now,
      });
      expect(paused).toMatchObject({ name: 'lead_waves', isOn: false, changedBy: founderId });
      expect(await auditRows('runtime_switch:lead_waves')).toEqual([
        {
          actor: `founder:${founderId}`,
          action: 'runtime_switch.change',
          before: { isOn: true },
          after: { isOn: false },
          reason: 'Bounce spike on wave 3',
        },
      ]);
      // Setting a switch to what it is writes nothing.
      await setSwitch(app, 'lead_waves', false, { founderId, reason: 'again', now: tick() });
      expect(await auditRows('runtime_switch:lead_waves')).toHaveLength(1);

      await expect(
        setSwitch(app, 'no_such_switch', false, { founderId, reason: 'x', now: tick() }),
      ).rejects.toBeInstanceOf(UnknownSwitchError);
      await expect(
        setSwitch(app, 'status_banner', true, { founderId, reason: 'x', now: tick() }),
      ).rejects.toBeInstanceOf(UnknownSwitchError);
    });

    it('refuse a change that is not audited, not a founder’s or not moving time forward', async () => {
      // Without an audit row: refused at COMMIT.
      await expect(
        app`UPDATE runtime_switches SET is_on = false, changed_by = ${founderId}, changed_at = ${tick()}
            WHERE name = 'agent_nudges'`,
      ).rejects.toThrow(/changed without an audit row/);
      // An audit row without a reason does not count.
      await expect(
        app.begin(async (tx) => {
          const now = tick();
          await tx`UPDATE runtime_switches SET is_on = false, changed_by = ${founderId}, changed_at = ${now}
                   WHERE name = 'agent_nudges'`;
          await tx`INSERT INTO audit_log (actor, action, entity, at)
                   VALUES (${`founder:${founderId}`}, 'runtime_switch.change', 'runtime_switch:agent_nudges', ${now})`;
        }),
      ).rejects.toThrow(/changed without an audit row/);

      const [fan] = await db.sql<{ id: string }[]>`
        INSERT INTO users (email, email_normalized) VALUES ('fan.switch@example.test', 'fan.switch@example.test')
        RETURNING id
      `;
      await expect(
        setSwitch(app, 'agent_nudges', false, {
          founderId: fan?.id ?? '',
          reason: 'x',
          now: tick(),
        }),
      ).rejects.toThrow(/only an owner changes a switch/);
      // A bare update that does not move time forward is refused.
      await expect(
        app.begin(async (tx) => {
          const old = new Date('2020-01-01T00:00:00Z');
          await tx`UPDATE runtime_switches SET is_on = false, changed_by = ${founderId}, changed_at = ${old}
                   WHERE name = 'agent_nudges'`;
          await tx`INSERT INTO audit_log (actor, action, entity, at, reason)
                   VALUES (${`founder:${founderId}`}, 'runtime_switch.change', 'runtime_switch:agent_nudges', ${old}, 'x')`;
        }),
      ).rejects.toThrow(/needs a new changed_at/);
      await expect(
        app`UPDATE runtime_switches SET message = 'Hi', changed_by = ${founderId}, changed_at = ${tick()}
            WHERE name = 'agent_nudges'`,
      ).rejects.toThrow(/runtime_switches_banner_only/);
      await expect(
        app`UPDATE runtime_switches SET name = 'renamed' WHERE name = 'agent_nudges'`,
      ).rejects.toThrow(/permission denied/);
      expect((await listSwitches(app)).find((s) => s.name === 'agent_nudges')?.isOn).toBe(true);
    });

    it('show and hide the status banner, keeping its text, audited', async () => {
      const banner = {
        message: 'Checkout is paused while we fix a payment issue.',
        level: 'warning' as const,
        link: '/status',
      };
      expect(
        await setStatusBanner(app, banner, { founderId, reason: 'Stripe incident', now: tick() }),
      ).toEqual(banner);
      expect(await storedBanner(app)).toMatchObject({ shown: true, banner });
      expect(
        await setStatusBanner(app, null, { founderId, reason: 'Resolved', now: tick() }),
      ).toBeNull();
      expect(await storedBanner(app)).toMatchObject({ shown: false, banner });
      const rows = await auditRows('runtime_switch:status_banner');
      expect(rows.map((r) => [r.before, r.after, r.reason])).toEqual([
        [null, banner, 'Stripe incident'],
        [banner, null, 'Resolved'],
      ]);
      // The table keeps links to this site's paths or https, and banners to one short sentence.
      for (const link of [
        '//evil.example',
        'javascript:alert(1)',
        'http://plain.example',
        '/a b',
      ]) {
        await expect(
          setStatusBanner(app, { ...banner, link }, { founderId, reason: 'x', now: tick() }),
        ).rejects.toThrow(/runtime_switches_link_check/);
      }
      await expect(
        setStatusBanner(
          app,
          { ...banner, message: 'x'.repeat(201) },
          { founderId, reason: 'x', now: tick() },
        ),
      ).rejects.toThrow(/runtime_switches_message_check/);
      expect(
        await setStatusBanner(
          app,
          { ...banner, link: 'https://status.streamerpay.example/incidents/42' },
          { founderId, reason: 'x', now: tick() },
        ),
      ).toMatchObject({ link: 'https://status.streamerpay.example/incidents/42' });
      await setStatusBanner(app, null, { founderId, reason: 'x', now: tick() });
    });
  });

  describe('the sign-ups gate (M1a.28)', () => {
    it('stands at its default until a founder sets it, then at what they set', async () => {
      expect(signupsOpenByDefault('production')).toBe(false);
      expect(signupsOpenByDefault('staging')).toBe(true);
      const read = (byDefault: boolean) =>
        createSwitchReader(app, { ttlMs: 0 }).signupsOpen(byDefault);
      expect([await read(true), await read(false)]).toEqual([true, false]);
      expect(await storedSignups(app, true)).toMatchObject({ isOn: true, changedBy: null });
      // It is no kill switch: the list of those leaves it out.
      expect((await listSwitches(app)).map((s) => s.name)).not.toContain('signups_open');

      // Closing sign-ups that are open only by default is a change, audited like any other.
      const change = (on: boolean, reason: string) =>
        setSwitch(app, 'signups_open', on, { founderId, reason, now: tick() });
      expect(await change(false, 'Terms first')).toMatchObject({
        isOn: false,
        changedBy: founderId,
      });
      expect([await read(true), await read(false)]).toEqual([false, false]);
      await change(true, 'The terms are final');
      expect([await read(true), await read(false)]).toEqual([true, true]);
      expect(await storedSignups(app, false)).toMatchObject({ isOn: true, changedBy: founderId });
      // Setting it to what it is writes nothing.
      await change(true, 'Again');
      expect((await auditRows('runtime_switch:signups_open')).map((row) => row.reason)).toEqual([
        'Terms first',
        'The terms are final',
      ]);
    });
  });

  describe('races and odd input (M0.25 review)', () => {
    it('lets one of two founders making the same change at once make it, with one audit row', async () => {
      const second = await issueConsoleInvite(db.sql, {
        email: 'switch.second@example.test',
        now: new Date(clockMs),
      });
      const now = tick();
      const results = await Promise.all(
        [founderId, second.userId].map((id) =>
          setSwitch(app, 'agent_nudges', false, { founderId: id, reason: 'Spam wave', now }),
        ),
      );
      expect(results.every((state) => !state.isOn)).toBe(true);
      expect(await auditRows('runtime_switch:agent_nudges')).toHaveLength(1);

      // A server whose clock is behind still records the change, just after the last one.
      const behind = new Date('2020-01-01T00:00:00Z');
      const resumed = await setSwitch(app, 'agent_nudges', true, {
        founderId,
        reason: 'Over',
        now: behind,
      });
      expect(resumed.isOn).toBe(true);
      expect(resumed.changedAt.getTime()).toBeGreaterThan(now.getTime());
      const banner = await setStatusBanner(
        app,
        { message: 'Hello.', level: 'info', link: null },
        { founderId, reason: 'x', now: behind },
      );
      expect(banner?.message).toBe('Hello.');
      await setStatusBanner(app, null, { founderId, reason: 'x', now: tick(60_000) });
    });

    it('treats a name the table could never hold as unknown', async () => {
      for (const name of [
        '\u0000',
        'Lead_Waves',
        'checkout:',
        'a'.repeat(200),
        'checkout:hor ror',
      ]) {
        await expect(
          setSwitch(app, name, false, { founderId, reason: 'x', now: tick() }),
        ).rejects.toBeInstanceOf(UnknownSwitchError);
      }
    });

    it('reloads when the clock went backwards', async () => {
      let readerMs = 100_000;
      const reader = createSwitchReader(app, { clock: () => readerMs });
      const before = await reader.isPaused('lead_waves');
      // Flip it: a paused feature is turned on, a running one off.
      await setSwitch(app, 'lead_waves', before, { founderId, reason: 'x', now: tick(60_000) });
      readerMs = 40_000;
      expect(await reader.isPaused('lead_waves')).toBe(!before);
    });
  });

  describe('isPaused()', () => {
    it('reads through a cache that shows a change within 10 seconds', async () => {
      let readerMs = 0;
      const reader = createSwitchReader(app, { clock: () => readerMs });
      expect(await reader.isPaused('overlay_alerts')).toBe(false);
      await setSwitch(app, 'overlay_alerts', false, {
        founderId,
        reason: 'Spam raid',
        now: tick(),
      });
      // Cached: the change is not seen yet.
      readerMs = 4_000;
      expect(await reader.isPaused('overlay_alerts')).toBe(false);
      // Once the cache is 5 seconds old, the next read sees it.
      readerMs = 5_000;
      expect(await reader.isPaused('overlay_alerts')).toBe(true);
      expect(await reader.statusBanner()).toBeNull();

      // Many reads at once share one load.
      readerMs = 20_000;
      const reads = await Promise.all(
        Array.from({ length: 20 }, () => reader.isPaused('overlay_alerts')),
      );
      expect(reads.every(Boolean)).toBe(true);

      // A game with no checkout switch is paused; any other unknown name is a mistake.
      expect(await reader.isPaused('checkout:horror')).toBe(false);
      expect(await reader.isPaused('checkout:not-a-game')).toBe(true);
      await expect(reader.isPaused('lead_wave' as never)).rejects.toBeInstanceOf(
        UnknownSwitchError,
      );
      await expect(reader.isPaused('status_banner' as never)).rejects.toBeInstanceOf(
        UnknownSwitchError,
      );
    });

    it('sees a change within 10 seconds of real time', async () => {
      const reader = createSwitchReader(app);
      expect(await reader.isPaused('payout_drafting')).toBe(false);
      const changedAt = Date.now();
      await setSwitch(app, 'payout_drafting', false, {
        founderId,
        reason: 'Bank holiday',
        now: tick(),
      });
      while (!(await reader.isPaused('payout_drafting'))) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      expect(Date.now() - changedAt).toBeLessThan(10_000);
    }, 15_000);

    it('shows the banner it reads', async () => {
      const reader = createSwitchReader(app, { ttlMs: 0 });
      await setStatusBanner(
        app,
        { message: 'Back soon.', level: 'info', link: null },
        { founderId, reason: 'Maintenance', now: tick() },
      );
      expect(await reader.statusBanner()).toEqual({
        message: 'Back soon.',
        level: 'info',
        link: null,
      });
      await setStatusBanner(app, null, { founderId, reason: 'Done', now: tick() });
      expect(await reader.statusBanner()).toBeNull();
    });
  });
});
