import { randomUUID } from 'node:crypto';

import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { listAuditRecords, writeAudit } from './audit';
import { issueConsoleInvite } from './console';
import { useMigratedDatabase } from './test-helpers';

describe('the audit log viewer’s query (plan 3.8, 14.2)', () => {
  const db = useMigratedDatabase();
  let app: postgres.Sql;
  let founderId = '';

  beforeAll(async () => {
    app = postgres(db.url, {
      prepare: false,
      max: 2,
      connection: { options: '-c role=sp_app' },
      onnotice: () => undefined,
    });
    founderId = (
      await issueConsoleInvite(db.sql, { email: 'owner@example.test', now: new Date('2027-01-01') })
    ).userId;
    const at = (minute: number) => new Date(`2027-01-02T10:${String(minute).padStart(2, '0')}:00Z`);
    await writeAudit(
      app,
      {
        actor: `founder:${founderId}`,
        action: 'runtime_switch.change',
        entity: 'runtime_switch:lead_waves',
        before: { isOn: true },
        after: { isOn: false },
        reason: 'Bounce rate 4% on the last wave',
      },
      at(1),
    );
    await writeAudit(
      app,
      { actor: 'system:nightly', action: 'ledger.check', entity: 'ledger:2027-01-01', after: {} },
      at(2),
    );
    await writeAudit(
      app,
      {
        actor: `founder:${founderId}`,
        action: 'runtime_switch.change',
        entity: 'runtime_switch:lead_waves',
        before: { isOn: false },
        after: { isOn: true },
        reason: 'Fixed the list; 100%_clean',
      },
      at(3),
    );
  });

  afterAll(async () => {
    await app.end({ timeout: 5 });
  });

  const mine = <T extends { actor: string }>(rows: T[]) =>
    rows.filter((r) => r.actor === `founder:${founderId}` || r.actor === 'system:nightly');

  it('lists the newest first, with the founder’s address and the values before and after', async () => {
    const rows = mine(await listAuditRecords(app));
    expect(rows.map((r) => r.action)).toEqual([
      'runtime_switch.change',
      'ledger.check',
      'runtime_switch.change',
    ]);
    expect(rows[0]).toMatchObject({
      actorEmail: 'owner@example.test',
      entity: 'runtime_switch:lead_waves',
      before: { isOn: false },
      after: { isOn: true },
      reason: 'Fixed the list; 100%_clean',
    });
    expect(rows[1]?.actorEmail).toBeNull();
  });

  it('pages back from a row, and keeps to the limit', async () => {
    const [first] = await listAuditRecords(app, { limit: 1 });
    const older = await listAuditRecords(app, { before: first?.id ?? '', limit: 200 });
    expect(older.some((r) => r.id === first?.id)).toBe(false);
    expect(older.every((r) => r.at.getTime() <= (first?.at.getTime() ?? 0))).toBe(true);
    expect(await listAuditRecords(app, { limit: 0 })).toHaveLength(1);
  });

  it('searches action, entity and reason, taking % and _ literally', async () => {
    expect(mine(await listAuditRecords(app, { search: 'ledger' })).map((r) => r.action)).toEqual([
      'ledger.check',
    ]);
    expect(mine(await listAuditRecords(app, { search: 'bounce' })).map((r) => r.reason)).toEqual([
      'Bounce rate 4% on the last wave',
    ]);
    expect(mine(await listAuditRecords(app, { search: '100%_' }))).toHaveLength(1);
    expect(await listAuditRecords(app, { search: '%_' })).toHaveLength(1);
  });

  it('finds by an ID whatever names it, also in the values before and after', async () => {
    const [from, to] = [randomUUID(), randomUUID()];
    await writeAudit(
      app,
      {
        ...{ actor: `founder:${founderId}`, action: 'thing.move', entity: `thing:${randomUUID()}` },
        ...{ before: { owner: from }, after: { owner: to, isOn: true } },
      },
      new Date('2027-01-03T10:00:00Z'),
    );
    for (const id of [from, to.toUpperCase()]) {
      expect((await listAuditRecords(app, { search: id })).map((r) => r.action)).toEqual([
        'thing.move',
      ]);
    }
    // Any other word is looked for where it means something.
    expect(await listAuditRecords(app, { search: 'isOn' })).toEqual([]);
  });

  it('ignores a cursor that is not an ID', async () => {
    expect((await listAuditRecords(app, { before: "x' OR 1=1 --" })).length).toBeGreaterThan(0);
  });
});
