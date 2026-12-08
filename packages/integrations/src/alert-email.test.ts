import { describe, expect, it } from 'vitest';

import { alertEmailNotifier } from './alert-email';
import {
  createMailer,
  EmailTransportError,
  memoryTransport,
  type EmailTransport,
  type TransportMessage,
} from './email';

const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const incident = {
  id: '01890a5d-ac96-774b-bcce-b302099a8057',
  key: 'queue_stalled:resend-event',
  title: 'Queue resend-event has had a job waiting over 15 minutes',
  detail: { waiting: 1 },
  openedAt: new Date('2027-12-01T09:00:00Z'),
};

/** A Resend stand-in that fails the listed recipients once each, with the given error. */
function flakyTransport(failures: Map<string, EmailTransportError>) {
  const inner = memoryTransport();
  const transport: EmailTransport & { sent: readonly TransportMessage[] } = {
    get sent() {
      return inner.sent;
    },
    async send(message) {
      const failure = failures.get(message.to);
      if (failure) {
        failures.delete(message.to);
        throw failure;
      }
      return inner.send(message);
    },
  };
  return transport;
}

const notifierFor = (transport: EmailTransport, recipients: string[]) =>
  alertEmailNotifier({
    mailer: createMailer({
      transport,
      senders: {
        transactional: 'StreamerPay <alerts@mail.streamerpay.example>',
        lead: 'StreamerPay <hello@news.streamerpay.example>',
      },
      company,
      recipient: async () => ({ suppression: null, preferences: {} }),
    }),
    company,
    recipients: async () => recipients,
  });

describe('the founder alert notifier (plan 3.8)', () => {
  it('reaches every founder, retrying only the ones a passing error stopped', async () => {
    const transport = flakyTransport(
      new Map([['bo@example.test', new EmailTransportError('rate limited', true, 429)]]),
    );
    const notify = notifierFor(transport, [
      'ada@example.test',
      'bo@example.test',
      'cy@example.test',
    ]);
    // Bo was rate-limited: the notification is tried again, but Ada and Cy have theirs.
    await expect(notify(incident)).rejects.toThrow(/could not be emailed yet/);
    expect(transport.sent.map((m) => m.to)).toEqual(['ada@example.test', 'cy@example.test']);
    // The retry reaches Bo, and Ada and Cy get nothing new (same key, same body).
    await notify(incident);
    expect(transport.sent.map((m) => m.to)).toEqual([
      'ada@example.test',
      'cy@example.test',
      'bo@example.test',
    ]);
    expect(new Set(transport.sent.map((m) => m.idempotencyKey)).size).toBe(3);
    expect(
      transport.sent.every((m) => /^alert:[0-9a-f-]{36}:[0-9a-f]{16}$/.test(m.idempotencyKey)),
    ).toBe(true);
  });

  it('does not let one founder whose address cannot be mailed block the others', async () => {
    const transport = memoryTransport();
    const notify = notifierFor(transport, ['anna@företag.se', 'not an address', 'bo@example.test']);
    await notify(incident);
    expect(transport.sent.map((m) => m.to)).toEqual(['anna@företag.se', 'bo@example.test']);
  });

  it('counts a key already used (an earlier version of the email) as delivered', async () => {
    const transport = flakyTransport(
      new Map([
        [
          'ada@example.test',
          new EmailTransportError(
            'Resend refused the message (409 invalid_idempotent_request)',
            false,
            409,
          ),
        ],
      ]),
    );
    const notify = notifierFor(transport, ['ada@example.test']);
    await expect(notify(incident)).resolves.toBeUndefined();
  });

  it('fails when nobody was reached', async () => {
    await expect(notifierFor(memoryTransport(), [])(incident)).rejects.toThrow(
      'no founder to alert',
    );
    await expect(notifierFor(memoryTransport(), ['nobody'])(incident)).rejects.toThrow(
      'no founder could be emailed',
    );
  });
});
