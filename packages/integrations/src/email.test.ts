import { BaseLayout, renderEmail } from '@sp/emails';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  createMailer,
  emailTransportFor,
  EmailRefusedError,
  EmailTransportError,
  memoryTransport,
  RESEND_EMAILS_URL,
  resendTransport,
  type EmailMessage,
  type SuppressionReason,
} from './email';

const company = {
  legalName: 'StreamerPay Games AB',
  postalAddress: 'Storgatan 1, 111 22 Stockholm, Sweden',
};
const senders = {
  transactional: 'StreamerPay <hello@mail.streamerpay.example>',
  lead: 'StreamerPay <hello@news.streamerpay.example>',
};
const UNSUBSCRIBE = 'https://streamerpay.example/unsubscribe?t=abc&s=lead';
const ONE_CLICK = 'https://streamerpay.example/unsubscribe/one-click?t=abc';

const rendered = (unsubscribeUrl: string | null, body = 'A new game is coming.') =>
  renderEmail(
    createElement(BaseLayout, {
      company,
      unsubscribeUrl,
      subject: 'News from StreamerPay',
      preheader: 'News from StreamerPay',
      children: body,
    }),
  );

function setup(suppressed: Record<string, SuppressionReason> = {}) {
  const transport = memoryTransport();
  const mailer = createMailer({
    transport,
    senders,
    company,
    recipient: async (email: string) => ({
      suppression: suppressed[email] ?? null,
      preferences: {},
    }),
  });
  return { transport, mailer };
}

async function leadMail(overrides: Partial<EmailMessage> = {}): Promise<EmailMessage> {
  const { html, text } = await rendered(UNSUBSCRIBE);
  return {
    kind: 'lead',
    to: 'Maya@Example.test',
    subject: 'A new game from the founders',
    html,
    text,
    idempotencyKey: 'lead:E1:lead-123',
    unsubscribeUrl: UNSUBSCRIBE,
    oneClickUrl: ONE_CLICK,
    ...overrides,
  };
}

async function receipt(overrides: Partial<EmailMessage> = {}): Promise<EmailMessage> {
  const { html, text } = await rendered(null, 'Your receipt.');
  return {
    kind: 'receipt',
    to: 'buyer@example.test',
    subject: 'Your receipt',
    html,
    text,
    idempotencyKey: 'receipt:order-1',
    ...overrides,
  };
}

describe('the base layout (plan 3.7)', () => {
  it('carries the company postal address and, when given, the unsubscribe link', async () => {
    const commercial = await rendered(UNSUBSCRIBE);
    for (const part of [commercial.html, commercial.text]) {
      expect(part).toContain('StreamerPay Games AB');
      expect(part).toContain(company.postalAddress);
    }
    expect(commercial.html).toContain(
      'href="https://streamerpay.example/unsubscribe?t=abc&amp;s=lead"',
    );
    expect(commercial.text).toContain(UNSUBSCRIBE);
    expect(commercial.html).toContain('News from StreamerPay');
    const plain = await rendered(null);
    expect(plain.html).not.toContain('Unsubscribe');
    expect(plain.text).toContain(company.postalAddress);
  });
});

describe('the mailer (plan 3.7, T29)', () => {
  it('sends each stream from its own subdomain', async () => {
    const { transport, mailer } = setup();
    const first = await mailer.send(await leadMail());
    const second = await mailer.send(await receipt());
    expect(first).toEqual({ status: 'sent', id: expect.stringMatching(/^mem_[0-9a-f-]{36}$/) });
    expect(second).toEqual({ status: 'sent', id: expect.stringMatching(/^mem_[0-9a-f-]{36}$/) });
    expect(first).not.toEqual(second);
    expect(transport.sent.map((m) => [m.from, m.to])).toEqual([
      [senders.lead, 'maya@example.test'],
      [senders.transactional, 'buyer@example.test'],
    ]);
  });

  it('sends a message once per idempotency key, and needs one', async () => {
    const { transport, mailer } = setup();
    const message = await receipt();
    const first = await mailer.send(message);
    const retried = await mailer.send(message);
    expect(retried).toEqual(first);
    expect(transport.sent).toHaveLength(1);
    // The same key for a different message is refused, as Resend does.
    await expect(mailer.send({ ...message, subject: 'Another receipt' })).rejects.toMatchObject({
      status: 409,
      retryable: false,
    });
    for (const idempotencyKey of ['', 'has space', 'x'.repeat(257), 'naïve']) {
      await expect(mailer.send({ ...message, idempotencyKey })).rejects.toBeInstanceOf(
        EmailRefusedError,
      );
    }
  });

  it('puts the one-click unsubscribe headers on commercial mail only', async () => {
    const { transport, mailer } = setup();
    await mailer.send(await leadMail());
    expect(transport.sent[0]?.headers).toEqual({
      'List-Unsubscribe': `<${ONE_CLICK}>`,
      'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
    });
    await mailer.send(await receipt());
    expect(transport.sent[1]?.headers).toEqual({});
    // A commercial kind on the transactional stream (a recap to a creator) gets them too.
    const { html, text } = await rendered(UNSUBSCRIBE);
    await mailer.send(
      await receipt({
        kind: 'recap',
        html,
        text,
        unsubscribeUrl: UNSUBSCRIBE,
        oneClickUrl: ONE_CLICK,
        idempotencyKey: 'recap:stream-1',
      }),
    );
    expect(transport.sent[2]?.from).toBe(senders.transactional);
    expect(transport.sent[2]?.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('refuses commercial mail without its unsubscribe link, header URL or postal address', async () => {
    const { transport, mailer } = setup();
    const withoutLink = await rendered(null);
    const cases: Partial<EmailMessage>[] = [
      { unsubscribeUrl: undefined },
      { unsubscribeUrl: 'http://streamerpay.example/unsubscribe' },
      { unsubscribeUrl: 'mailto:unsubscribe@streamerpay.example' },
      { html: withoutLink.html, text: withoutLink.text },
      { text: 'Hi. No footer here.' },
      { html: '<p>No footer here.</p>' },
      { oneClickUrl: undefined },
      { oneClickUrl: 'http://streamerpay.example/unsubscribe/one-click' },
      { kind: 'made_up' as never },
    ];
    for (const overrides of cases) {
      await expect(mailer.send(await leadMail(overrides))).rejects.toBeInstanceOf(
        EmailRefusedError,
      );
    }
    expect(transport.sent).toHaveLength(0);
  });

  it('refuses malformed messages before anything is sent', async () => {
    const { transport, mailer } = setup();
    const message = await receipt();
    for (const overrides of [
      { to: 'not-an-address' },
      { subject: 'Line one\r\nBcc: everyone@example.test' },
      { subject: '  ' },
      { text: '' },
      { tags: { 'bad tag': 'x' } },
    ] as Partial<EmailMessage>[]) {
      await expect(mailer.send({ ...message, ...overrides })).rejects.toBeInstanceOf(
        EmailRefusedError,
      );
    }
    expect(transport.sent).toHaveLength(0);
  });

  it('sends nothing to a suppressed address, but lets a receipt reach someone who unsubscribed', async () => {
    // The decision itself is `sendPolicy` (@sp/domain); here, that the mailer follows it.
    const { transport, mailer } = setup({
      'bounced@example.test': 'bounce',
      'angry@example.test': 'complaint',
      'blocked@example.test': 'manual',
      'quiet@example.test': 'unsubscribe',
    });
    for (const [to, reason] of [
      ['bounced@example.test', 'bounce'],
      ['angry@example.test', 'complaint'],
      ['blocked@example.test', 'manual'],
      ['quiet@example.test', 'unsubscribed'],
    ] as const) {
      expect(await mailer.send(await leadMail({ to }))).toEqual({ status: 'suppressed', reason });
    }
    for (const to of ['bounced@example.test', 'angry@example.test', 'blocked@example.test']) {
      expect(await mailer.send(await receipt({ to }))).toMatchObject({ status: 'suppressed' });
    }
    expect(transport.sent).toHaveLength(0);
    expect(await mailer.send(await receipt({ to: 'quiet@example.test' }))).toMatchObject({
      status: 'sent',
    });
    expect(transport.sent.map((m) => m.to)).toEqual(['quiet@example.test']);
  });
});

describe('the Resend transport', () => {
  const message = {
    from: senders.lead,
    to: 'maya@example.test',
    subject: 'Hello',
    html: '<p>Hello</p>',
    text: 'Hello',
    headers: { 'List-Unsubscribe': `<${UNSUBSCRIBE}>` },
    idempotencyKey: 'lead:E1:lead-123',
    tags: [{ name: 'stream', value: 'lead' }],
  };

  it('posts the message with its key and headers', async () => {
    const fetch = vi.fn(async () => Response.json({ id: 're_msg_1' }));
    expect(await resendTransport('re_test_key_123', { fetch }).send(message)).toEqual({
      id: 're_msg_1',
    });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(RESEND_EMAILS_URL);
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer re_test_key_123',
      'Idempotency-Key': 'lead:E1:lead-123',
    });
    expect(JSON.parse(String(init.body))).toEqual({
      from: senders.lead,
      to: ['maya@example.test'],
      subject: 'Hello',
      html: '<p>Hello</p>',
      text: 'Hello',
      headers: { 'List-Unsubscribe': `<${UNSUBSCRIBE}>` },
      tags: [{ name: 'stream', value: 'lead' }],
    });
  });

  it('says which failures a retry can fix', async () => {
    const answer = (status: number, name: string) =>
      resendTransport('re_test_key_123', {
        fetch: async () => Response.json({ name, message: 'x' }, { status }),
      }).send(message);
    for (const [status, name, retryable] of [
      [429, 'rate_limit_exceeded', true],
      [500, 'internal_server_error', true],
      [409, 'concurrent_idempotent_requests', true],
      [409, 'invalid_idempotent_request', false],
      [422, 'validation_error', false],
      [403, 'invalid_api_key', false],
    ] as const) {
      await expect(answer(status, name)).rejects.toMatchObject({ retryable, status });
    }
    // Accepted, but the answer was cut off: retried under the same key, never refused.
    const cutOff = resendTransport('re_test_key_123', {
      fetch: async () => new Response('{"id":"re_1', { status: 200 }),
    });
    await expect(cutOff.send(message)).rejects.toMatchObject({ retryable: true, status: 200 });
    const down = resendTransport('re_test_key_123', {
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(down.send(message)).rejects.toMatchObject({ retryable: true });
    await expect(down.send(message)).rejects.toBeInstanceOf(EmailTransportError);
  });

  it('is used whenever a key is set, and the memory transport only in development and tests', () => {
    expect(emailTransportFor({ APP_ENV: 'test' })).toHaveProperty('sent');
    expect(emailTransportFor({ APP_ENV: 'development' })).toHaveProperty('sent');
    expect(
      emailTransportFor({ APP_ENV: 'test', RESEND_API_KEY: 're_test_key_123' }),
    ).not.toHaveProperty('sent');
    expect(() => emailTransportFor({ APP_ENV: 'production' })).toThrow(/RESEND_API_KEY/);
    expect(() => emailTransportFor({ APP_ENV: 'staging' })).toThrow(/RESEND_API_KEY/);
  });
});
