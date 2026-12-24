import type { FounderDigestContent } from '@sp/emails';
import { describe, expect, it } from 'vitest';

import { founderDigestSender } from './digest-email';
import { createMailer, EmailTransportError, memoryTransport, type EmailTransport } from './email';

const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const digest: FounderDigestContent = {
  open: 3,
  kinds: [
    { label: 'Support', count: 2 },
    { label: 'Refund review', count: 1 },
  ],
  next: [
    {
      label: 'Refund review',
      decision: 'Approve refund',
      count: 1,
      at: new Date('2027-03-04T09:00:00Z'),
    },
  ],
  decided: [{ label: 'Refund review', done: 'Refund approved', count: 2 }],
};

const senderFor = (
  transport: EmailTransport,
  recipient: () => Promise<{ suppression: 'bounce' | null; preferences: object }> = async () => ({
    suppression: null,
    preferences: {},
  }),
) =>
  founderDigestSender({
    mailer: createMailer({
      transport,
      senders: {
        transactional: 'StreamerPay <alerts@mail.streamerpay.example>',
        lead: 'StreamerPay <hello@news.streamerpay.example>',
      },
      company,
      recipient,
    }),
    company,
    origin: 'https://streamerpay.example',
  });

const failing = (error: Error): EmailTransport => ({
  send: () => Promise.reject(error),
});

describe('the founders’ weekly digest (plan 14.2, P36 part 3)', () => {
  it('says how much waits, what the rules decide and decided, and links to the queue', async () => {
    const transport = memoryTransport();
    expect(await senderFor(transport)('ada@example.test', digest, '2027-03-01')).toBe('delivered');
    const [mail] = transport.sent;
    expect(mail).toMatchObject({
      to: 'ada@example.test',
      from: 'StreamerPay <alerts@mail.streamerpay.example>',
      subject: '3 things to decide',
      headers: {},
      tags: [{ name: 'kind', value: 'digest' }],
    });
    expect(mail?.idempotencyKey).toMatch(/^digest:2027-03-01:[0-9a-f]{16}$/);
    expect(mail?.text).toContain('Support: 2');
    expect(mail?.text).toContain('Refund review: Approve refund on Mar 4, 09:00 UTC.');
    expect(mail?.text).toContain('Refund review: Refund approved, 2 times.');
    expect(mail?.text).toContain('https://streamerpay.example/console/queue');
    expect(mail?.html).toContain('The first one decides itself on Mar 4, 09:00 UTC.');
    expect(mail?.html).toContain(company.postalAddress);
  });

  it('says so when nothing waits, or nothing decides itself', async () => {
    const transport = memoryTransport();
    const send = senderFor(transport);
    await send('ada@example.test', { open: 0, kinds: [], next: [], decided: [] }, '2027-03-01');
    await send(
      'ada@example.test',
      { open: 1, kinds: [{ label: 'Reply', count: 1 }], next: [], decided: [] },
      '2027-03-08',
    );
    expect(transport.sent.map((mail) => mail.subject)).toEqual([
      "Queue's clear",
      '1 thing to decide',
    ]);
    expect(transport.sent[0]?.text).toContain('Go play something.');
    expect(transport.sent[0]?.text).not.toContain('/console/queue');
    expect(transport.sent[1]?.html).toContain('None of it decides itself.');
  });

  it('gives each founder a key of their own for the week', async () => {
    const transport = memoryTransport();
    const send = senderFor(transport);
    await send('ada@example.test', digest, '2027-03-01');
    await send('bo@example.test', digest, '2027-03-01');
    await send('ada@example.test', digest, '2027-03-08');
    expect(new Set(transport.sent.map((mail) => mail.idempotencyKey)).size).toBe(3);
  });

  it('tells what may pass from what never will', async () => {
    const outcome = (error: Error) =>
      senderFor(failing(error))('ada@example.test', digest, '2027-03-01');
    // The key was used already, by an earlier wording: they have it.
    expect(await outcome(new EmailTransportError('key reused', false, 409))).toBe('delivered');
    expect(await outcome(new EmailTransportError('refused', false, 422))).toBe('unreachable');
    await expect(outcome(new EmailTransportError('rate limited', true, 429))).rejects.toThrow(
      'rate limited',
    );
    // An address that bounced, or is none.
    const bounced = senderFor(memoryTransport(), async () => ({
      suppression: 'bounce' as const,
      preferences: {},
    }));
    expect(await bounced('ada@example.test', digest, '2027-03-01')).toBe('unreachable');
    expect(await senderFor(memoryTransport())('nobody', digest, '2027-03-01')).toBe('unreachable');
    // A lookup that failed says nothing about the address.
    const down = senderFor(memoryTransport(), () => Promise.reject(new Error('database down')));
    await expect(down('ada@example.test', digest, '2027-03-01')).rejects.toThrow('database down');
  });
});
