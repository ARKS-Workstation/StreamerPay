import type { BatchPayout, PayoutBatch } from '@sp/db';
import { describe, expect, it } from 'vitest';

import { batchRow, batchView, firstPayoutRow } from './lib/payout-view';

const now = new Date('2027-02-10T12:00:00Z');
const dates = { locale: 'en-US', timeZone: 'UTC', now };

const payout = (
  handle: string,
  amountCents: bigint,
  more: Partial<BatchPayout> = {},
): BatchPayout => ({
  ...{
    id: `id-${handle}`,
    creatorId: `creator-${handle}`,
    handle,
    payee: 'Maya Lind',
    country: 'SE',
  },
  ...{ amountCents, sales: 4, first: false, byHand: false, account: 'active' },
  ...{ newDetails: false, olderDetails: false, failedDetails: false, takenBack: false },
  ...{ heldFor: null, openItems: 0, sentBeforeCents: 0n, sentBackCents: 0n, status: 'included' },
  ...{ exportedAt: null, leftAt: null, paidAt: null },
  ...{ bankReference: null, failedAt: null, failure: null, failureReason: null },
  ...more,
});

const batch = (payouts: BatchPayout[], more: Partial<PayoutBatch> = {}): PayoutBatch => ({
  ...{
    id: 'b1',
    period: '2027-02-01',
    status: 'draft',
    cutoffAt: new Date('2027-02-01T06:00:00Z'),
  },
  ...{ approvedAt: null, approvedBy: null, exportedAt: null, provider: null, closedAt: null },
  ...{ providerReference: null, fileFormat: null, exportError: null, fileUntil: null },
  ...{ exportAskedAt: null, fileTakenAt: null, fileTakenBy: null },
  ...{ exportable: false, readySince: 0, digest: 'd'.repeat(64) },
  payouts,
  ...more,
});

describe('a payout batch on its page (plan 7.2, design 7.2)', () => {
  it('says when somebody has given other bank details since, and how many were cleared too late', () => {
    const view = batchView(
      batch([payout('maya', 21460n, { olderDetails: true })], {
        ...{ status: 'approved', readySince: 2 },
      }),
      dates,
      now,
    );
    expect(view.readySince).toBe(2);
    expect(view.rows[0]?.flags).toEqual([
      { says: 'Gave other bank details since: this goes to the earlier ones', serious: true },
    ]);
    expect(view.toLookAt).toBe(1);
  });

  it('has its month, its steps, its figures and its last day to leave our bank', () => {
    const view = batchView(
      batch([
        payout('noa', 120400n, { first: true }),
        payout('maya', 21460n, { newDetails: true }),
      ]),
      dates,
      now,
    );
    expect(view).toMatchObject({
      ...{ name: '2027-02', month: 'February 2027', transfers: 2, total: '$1,418.60' },
      ...{ preparedAt: 'Feb 1, 2027, 6:00 AM', toLookAt: 0 },
      // Ten working days after a Monday.
      leavesBy: 'Feb 15',
    });
    expect(view.steps.map(({ label, state, when }) => [label, state, when])).toEqual([
      ['Draft', 'current', 'Feb 1'],
      ['Approved', 'next', null],
      ['Exported', 'next', null],
      ['Paid', 'next', null],
    ]);
    expect(view.figures).toEqual([
      { label: 'Total', value: '$1,418.60', note: '2 transfers' },
      { label: 'Largest', value: '$1,204.00', note: 'noa' },
      { label: 'First payouts', value: '1' },
      { label: 'New bank details', value: '1' },
    ]);
  });

  it('puts first what somebody has to look into, then what is good to know, then the rest', () => {
    const view = batchView(
      batch([
        payout('largest', 90000n),
        payout('closed', 80000n, { account: 'closed' }),
        payout('first', 70000n, { first: true, byHand: true }),
        payout('asked', 60000n, { openItems: 2 }),
        payout('suspended', 50000n, { account: 'suspended', openItems: 1 }),
        payout('held', 40000n, { heldFor: 'fraud_review' }),
        payout('twice', 35000n, { sentBeforeCents: 9000n }),
        payout('fraud', 34000n, { takenBack: true }),
        payout('refused', 33000n, { failedDetails: true }),
        payout('came back', 32000n, { sentBackCents: 9000n }),
        payout('paused', 30000n, { account: 'paused' }),
      ]),
      dates,
      now,
    );
    expect(view.rows.map(({ handle, flags }) => [handle, flags.map(({ says }) => says)])).toEqual([
      ['asked', ['2 open items in the queue']],
      ['suspended', ['1 open item in the queue', 'Suspended']],
      ['held', ['On hold by now: a fraud review']],
      ['twice', ['$90.00 of it went to the bank before']],
      ['fraud', ['Take out: a founder took back sales in it since']],
      ['refused', ['These bank details didn’t work before']],
      ['closed', ['Account closed, the last payout']],
      ['first', ['First payout', 'Let go by hand']],
      // That is how it goes when an account was closed, and nothing to look into by itself.
      ['came back', ['$90.00 was marked as sent back before']],
      ['largest', []],
      // Paused emails say nothing about their money.
      ['paused', []],
    ]);
    expect(view.toLookAt).toBe(6);
  });

  it('does not ask to take somebody out whose transfer has left', () => {
    const at = new Date('2027-02-01T09:00:00Z');
    const sent = { exportedAt: at, leftAt: at, status: 'exported', takenBack: true } as const;
    const [row] = batchView(batch([payout('fraud', 1n, sent)]), dates, now).rows;
    expect(row?.flags).toEqual([{ says: 'A founder took back sales in it since', serious: true }]);
  });

  it('says whom a transfer goes to, and never to which account', () => {
    const [row] = batchView(batch([payout('maya', 21460n)]), dates, now).rows;
    expect(row).toMatchObject({
      ...{ payee: 'Maya Lind, Sweden', amount: '$214.60', cents: '21460', sales: 4, note: null },
      href: '/console/messages/people/creator-maya',
    });
  });

  it('counts what the bank has confirmed, and lists what came back with its reason', () => {
    const at = new Date('2027-02-01T09:00:00Z');
    const sent = { exportedAt: at, leftAt: at, status: 'exported' } as const;
    const view = batchView(
      batch(
        [
          payout('noa', 120400n, sent),
          payout('maya', 21460n, {
            ...sent,
            ...{ status: 'paid', paidAt: new Date('2027-02-03T10:00:00Z'), bankReference: 'SP-31' },
          }),
          payout('sam', 5000n, {
            ...{ ...sent, status: 'failed', failure: 'returned', failedAt: at },
            failureReason: 'Account closed.',
          }),
          payout('kim', 4000n, {
            status: 'failed',
            failure: 'not_sent',
            failureReason: 'No IBAN.',
          }),
        ],
        { status: 'exported', approvedAt: at, exportedAt: at },
      ),
      dates,
      now,
    );
    expect(view.steps.map(({ state }) => state)).toEqual(['done', 'done', 'current', 'next']);
    expect(view.figures.map(({ label, value, note }) => [label, value, note])).toEqual([
      ['Not confirmed yet', '$1,204.00', '1 transfer'],
      ['Paid', '$214.60', '1 transfer'],
      ['Failed', '$90.00', '2 transfers'],
    ]);
    expect(view.open).toEqual({
      ...{ transfers: 1, cents: '120400', total: '$1,204.00', left: true },
    });
    expect(view.rows.map(({ handle, note }) => [handle, note])).toEqual([
      ['noa', 'Not confirmed yet'],
      ['maya', 'Paid Feb 3, SP-31'],
    ]);
    expect(view.failed).toMatchObject([
      {
        handle: 'sam',
        amount: '$50.00',
        what: 'Sent back',
        reason: 'Account closed.',
        when: 'Feb 1',
        mark: { failedAt: at.toISOString(), reference: null },
      },
      // It never left us, so it cannot have arrived.
      { handle: 'kim', amount: '$40.00', what: 'Taken out', reason: 'No IBAN.', mark: null },
    ]);
  });

  it('says what a bank file comes to, without whoever was taken out before it', () => {
    const at = new Date('2027-02-01T09:00:00Z');
    const out = { status: 'failed', failure: 'not_sent', failedAt: at } as const;
    const { transfers, total, figures, rows } = batchView(
      batch([payout('noa', 6000n, out), payout('kim', 4500n), payout('sam', 3000n)], {
        ...{ status: 'approved', approvedAt: at, exportAskedAt: at },
      }),
      dates,
      now,
    );
    expect([transfers, total]).toEqual([2, '$75.00']);
    expect(figures.slice(0, 2)).toEqual([
      { label: 'Total', value: '$75.00', note: '2 transfers' },
      { label: 'Largest', value: '$45.00', note: 'kim' },
    ]);
    expect(rows.map(({ handle }) => handle)).toEqual(['kim', 'sam']);
  });

  describe('how it stands with its bank file', () => {
    const at = new Date('2027-02-10T11:00:00Z');
    const by = 'ada@group.test';
    const file = (more: Partial<PayoutBatch>) =>
      batchView(
        batch([payout('maya', 3000n, { status: 'exported', exportedAt: at })], {
          ...{ status: 'exported', approvedAt: at, exportedAt: at, exportable: true },
          ...more,
        }),
        dates,
        now,
      ).file;

    it('waits, was taken, or nobody came for it', () => {
      expect(file({ fileUntil: at })).toEqual({
        ...{ state: 'waiting', until: '11:00 AM', taken: null, why: null, again: true },
      });
      expect(file({})).toMatchObject({ state: 'expired', taken: null, again: true });
      expect(file({ fileTakenAt: at, fileTakenBy: by })).toMatchObject({
        state: 'taken',
        taken: { at: '2027-02-10T11:00:00.000Z', by, when: 'Feb 10, 2027, 11:00 AM' },
      });
      // Another one waits, and the first is not forgotten.
      expect(file({ fileUntil: at, fileTakenAt: at, fileTakenBy: by })).toMatchObject({
        ...{ state: 'waiting', taken: { by } },
      });
    });

    it('is being made, takes too long, or could not be made', () => {
      const asked = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
      expect(file({ exportAskedAt: asked(1) }).state).toBe('being_made');
      expect(file({ exportAskedAt: asked(21) }).state).toBe('overdue');
      expect(file({ status: 'approved', exportAskedAt: asked(21) }).state).toBe('overdue');
      expect(file({ exportAskedAt: asked(1), exportError: 'No.' })).toMatchObject({
        ...{ state: 'failed', why: 'No.' },
      });
    });

    it('is nothing any more once the bank has the batch, or before it is approved', () => {
      expect(file({ exportable: false }).state).toBe('none');
      expect(file({ status: 'closed' }).state).toBe('none');
      expect(file({ status: 'draft' }).state).toBe('none');
    });
  });

  it('has every step behind it once it is closed, but those that it closed without', () => {
    const at = new Date('2027-02-03T09:00:00Z');
    const states = (payouts: BatchPayout[], more: Partial<PayoutBatch> = {}) =>
      batchView(
        batch(payouts, { status: 'closed', approvedAt: at, closedAt: at, ...more }),
        dates,
        now,
      ).steps.map(({ state }) => state);
    const went = { status: 'paid', exportedAt: at, leftAt: at, paidAt: at } as const;
    expect(states([payout('maya', 1n, went)], { exportedAt: at })).toEqual([
      ...['done', 'done', 'done', 'done'],
    ]);
    // Everybody was taken out of it before our bank heard of it.
    const out = { status: 'failed', failure: 'not_sent', failedAt: at } as const;
    expect(states([payout('maya', 1n, out)])).toEqual(['done', 'done', 'next', 'next']);
  });

  it('is one line among earlier batches, and a first payout that waits is another', () => {
    expect(
      batchRow({
        ...{ id: 'b0', period: '2027-01-01', status: 'closed', payouts: 12, totalCents: 91230n },
        ...{ failed: 2, failedCents: 6120n, unconfirmed: 0 },
      }),
    ).toEqual({
      ...{ id: 'b0', href: '/console/payouts/2027-01', month: 'January 2027', status: 'closed' },
      ...{ payouts: 12, total: '$912.30', failed: '2, $61.20', unconfirmed: 0 },
    });
    const nobody = { status: 'closed', payouts: 2, failed: 2 } as const;
    expect(
      batchRow({
        ...{ id: 'b0', period: '2027-01-01', totalCents: 1n, failedCents: 1n, unconfirmed: 0 },
        ...nobody,
      }).status,
    ).toBe('nobody_paid');
    expect(
      firstPayoutRow({ creatorId: 'c1', handle: 'ida', buyers: 2, amountCents: 3048n }),
    ).toMatchObject({ handle: 'ida', buyers: 2, amount: '$30.48' });
  });
});
