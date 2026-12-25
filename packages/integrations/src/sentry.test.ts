import type { ErrorEvent } from '@sentry/node';
import { describe, expect, it, vi } from 'vitest';

import { redactTokenUrl, scrubEvent, startSentry } from './sentry';

describe('Sentry (plan 3.8)', () => {
  it('starts only when a DSN is set', () => {
    const sdk = { init: vi.fn() };
    expect(startSentry({ dsn: undefined, environment: 'test', service: 'web' }, sdk)).toBe(false);
    expect(sdk.init).not.toHaveBeenCalled();
    expect(
      startSentry(
        { dsn: 'https://k@o0.ingest.sentry.io/1', environment: 'staging', service: 'api' },
        sdk,
      ),
    ).toBe(true);
    expect(sdk.init).toHaveBeenCalledWith(
      expect.objectContaining({
        environment: 'staging',
        serverName: 'api',
        dataCollection: expect.objectContaining({
          userInfo: false,
          cookies: false,
          genAI: { inputs: false, outputs: false },
        }),
      }),
    );
  });

  it('removes cookies, credentials, the client IP and URL tokens before sending', () => {
    const event = scrubEvent({
      type: undefined,
      request: {
        url: 'https://streamerpay.example/join?ref=MAYA',
        cookies: { sp_session: 'secret' },
        headers: {
          Authorization: 'Bearer x',
          'do-connecting-ip': '203.0.113.7',
          accept: 'text/html',
        },
        query_string: 'ref=MAYA',
      },
      user: { ip_address: '203.0.113.7', id: 'u1' },
    } as ErrorEvent);
    expect(event.request?.cookies).toBeUndefined();
    expect(event.request?.headers).toEqual({ accept: 'text/html' });
    expect(event.request?.url).toBe('https://streamerpay.example/join[redacted]');
    expect(event.request?.query_string).toBeUndefined();
    expect(event.user).toEqual({ id: 'u1' });
    expect(redactTokenUrl('https://streamerpay.example/o#abcdef0123456789')).toBe(
      'https://streamerpay.example/o[redacted]',
    );
    // Which of the overlay's addresses it was can be told, and no more than that.
    expect(redactTokenUrl('https://streamerpay.example/o/events?since=c4')).toBe(
      'https://streamerpay.example/o/events[redacted]',
    );
    expect(redactTokenUrl('/o/ticket')).toBe('/o/ticket[redacted]');
    for (const slip of ['/o/spo_abc', '/o/ticket/spo_abc', '/o/ticketspo_abc', '/o?spo_abc']) {
      expect(redactTokenUrl(slip)).toBe('/o[redacted]');
    }
    expect(redactTokenUrl(`https://streamerpay.example/unsubscribe?t=1.${'A'.repeat(60)}`)).toBe(
      'https://streamerpay.example/unsubscribe[redacted]',
    );
    expect(redactTokenUrl(`/unsubscribe/one-click?t=1.${'A'.repeat(60)}`)).toBe(
      '/unsubscribe/one-click[redacted]',
    );
    expect(redactTokenUrl(`https://streamerpay.example/notify/confirm?t=${'A'.repeat(43)}`)).toBe(
      'https://streamerpay.example/notify/confirm[redacted]',
    );
    // Where the WebSub hub calls: whoever knew the address could end the subscription.
    const callback = '/webhooks/youtube/3f0c7a52-6a0e-4d0c-9d1c-5b1f6a7e8c90';
    expect(redactTokenUrl(callback)).toBe('/webhooks/youtube[redacted]');
    expect(redactTokenUrl(`${callback}?hub.mode=subscribe&hub.challenge=1`)).toBe(
      '/webhooks/youtube[redacted]',
    );
    expect(redactTokenUrl('/webhooks/twitch')).toBe('/webhooks/twitch');
  });
});
