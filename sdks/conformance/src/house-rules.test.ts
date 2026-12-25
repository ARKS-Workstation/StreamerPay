import { randomUUID } from 'node:crypto';

import { GAME_ERRORS, type GameErrorCode } from '@sp/api-contract';
import { describe, expect, it } from 'vitest';

import { houseRules } from './house-rules';
import type { Exchange } from './wire';

const INSTALL = '7f9c24e8-3b1a-4c7d-9e52-0a6b8c4d1f30';

/** A request that breaks no rule, with this changed in it. */
const request = (change: Partial<Exchange> = {}): Exchange => ({
  ...{ at: new Date(0), asked: 'createDeviceCode', method: 'POST', path: '/v1/game/device-codes' },
  ...{ headers: { 'content-type': 'application/json' }, query: {}, bytes: Buffer.alloc(0) },
  body: { game: 'horror', install_id: INSTALL, platform: 'windows', device_name: 'PC' },
  ...{ answer: null, code: null, fault: null, got: null },
  ...change,
});
const manifest = (query: Record<string, string> = {}): Exchange =>
  request({
    ...{ asked: 'getManifest', method: 'GET', headers: {}, body: null },
    query: { platform: 'windows', channel: 'stable', version: '1.2.0', ...query },
  });
const body = (change: object) => {
  const { game, install_id, platform, device_name } = request().body as Record<string, string>;
  const all = { game, install_id, platform, device_name, ...change };
  return request({ body: JSON.parse(JSON.stringify(all)) as unknown });
};
/** What the rules say about these requests, or the last install ID when they say nothing. */
const verdict = (exchanges: Exchange[], earlier: string[] = []): string | null => {
  try {
    return houseRules(exchanges, new Set(earlier)).at(-1) ?? null;
  } catch (error) {
    return (error as Error).message;
  }
};

describe('what holds for every request', () => {
  it('has nothing against good ones, and gives the install ID', () => {
    expect(verdict([])).toBeNull();
    expect(verdict([manifest()])).toBeNull();
    expect(verdict([request(), manifest(), request()])).toBe(INSTALL);
    // An error that a good game can get as well.
    expect(verdict([request({ code: 'rate_limited' }), request({ code: 'a_later_code' })])).toBe(
      INSTALL,
    );
  });

  it('allows only what the contract has', () => {
    expect(verdict([request({ asked: 'unknown', method: 'GET', path: '/v1/user' })])).toBe(
      'It sends `GET /v1/user`, which is not in the contract.',
    );
    const wrong: [Exchange, string][] = [
      [body({ game: undefined }), 'body` must have required properties game'],
      [body({ platform: 'amiga' }), 'body/platform` must'],
      [body({ hardware_id: 'S3RIAL' }), 'it has no `body.hardware_id`'],
      [request({ headers: {} }), 'the body is not `application/json`'],
      [request({ query: { debug: '1' } }), 'it has no query'],
      [manifest({ channel: 'nightly' }), 'query/channel` must'],
      [manifest({ serial: '1' }), 'it has no `query.serial`'],
      [{ ...manifest(), body: { a: 1 } }, 'it has no body'],
      [
        request({
          asked: 'sendEvents',
          body: {
            events: [
              {
                ...{ event_id: INSTALL, type: 'chapter', chapter_id: 'ch1' },
                ...{ occurred_at: '2027-03-01T08:00:00Z', email: 'maya@player.test' },
              },
            ],
          },
        }),
        'it has no `body.events[0].email`',
      ],
    ];
    for (const [exchange, problem] of wrong) {
      expect(verdict([request(), exchange])).toContain(problem);
      expect(verdict([exchange])).toMatch(/^Its `\w+` request is not as the contract has it: /);
    }
  });

  it('allows none of the errors that only a wrong request gets', () => {
    const codes = (Object.keys(GAME_ERRORS) as GameErrorCode[]).filter(
      (code) => verdict([request({ code })]) !== INSTALL,
    );
    expect(codes).toEqual([
      ...['invalid_request', 'licence_required', 'licence_invalid', 'wrong_game'],
      ...['wrong_licence_kind', 'game_not_found', 'payload_too_large'],
      ...['unsupported_media_type', 'idempotency_key_reused'],
    ]);
    expect(verdict([request({ code: 'licence_required' })])).toBe(
      'Its `createDeviceCode` request gets `licence_required`.',
    );
  });

  it('lets a game hear from the server that nobody follows its channel any more', () => {
    const refused = (query: Record<string, string>) =>
      verdict([{ ...manifest(query), code: 'wrong_licence_kind' }]);
    expect(refused({ channel: 'early' })).toBeNull();
    // Its licence token says as much of a playtest.
    expect(refused({ channel: 'playtest' })).toMatch(/gets `wrong_licence_kind`/);
    const download = (channel: string) =>
      verdict([
        request({
          ...{ asked: 'createDownload', path: '/v1/game/horror/downloads' },
          body: { platform: 'windows', channel, version: '1.4.0' },
          code: 'wrong_licence_kind',
        }),
      ]);
    expect(download('early')).toBeNull();
    expect(download('playtest')).toMatch(/gets `wrong_licence_kind`/);
  });

  it('allows no request over and over', () => {
    const every = (seconds: number, times: number, change: Partial<Exchange> = {}) =>
      verdict(
        Array.from({ length: times }, (_, i) =>
          request({ at: new Date(i * seconds * 1000), ...change }),
        ),
      );
    expect(every(5, 11)).toMatch(/^It sends `createDeviceCode` more than 10 times in a minute/);
    expect(every(5, 10)).toBe(INSTALL);
    expect(every(6, 30)).toBe(INSTALL);
    // An activation is polled every five seconds, and has rules of its own.
    const poll = { device_code: 'x'.repeat(16), install_id: INSTALL, eula_version: '1.2.0' };
    expect(every(5, 30, { asked: 'exchangeDeviceCode', body: poll })).toBe(INSTALL);
  });

  it('keeps the licence token away from the file storage', () => {
    const file = (headers: Record<string, string>) =>
      request({ asked: 'uploadFile', method: 'PUT', path: '/files/x', headers, body: null });
    expect(verdict([file({ 'x-amz-acl': 'private' })])).toBeNull();
    expect(verdict([file({ authorization: 'Bearer x' })])).toMatch(/^It sends its licence token/);
  });

  it('wants one random install ID for each install', () => {
    const with_ = (install_id: string) => body({ install_id });
    expect(verdict([with_(INSTALL), with_(INSTALL.toUpperCase())])).toBe(INSTALL);
    expect(verdict([with_(INSTALL), with_(randomUUID())])).toMatch(/^It changes its install ID/);
    // Version 5 is a hash, such as one of a serial number.
    expect(verdict([with_('7f9c24e8-3b1a-5c7d-9e52-0a6b8c4d1f30')])).toMatch(/is no random UUID/);
    expect(verdict([with_(INSTALL)], [INSTALL])).toMatch(/of an earlier install on this device/);
    expect(verdict([with_(INSTALL)], [randomUUID()])).toBe(INSTALL);
  });

  it('wants another one, once, when another computer has the same install', () => {
    const with_ = (install_id: string) => body({ install_id });
    const refreshed = request({
      ...{ asked: 'refreshLicence', path: '/v1/game/token/refresh' },
      body: { refresh_token: 'x'.repeat(16), install_id: INSTALL },
    });
    const reused = { ...refreshed, code: 'refresh_token_reused' };
    const [other, third] = [randomUUID(), randomUUID()];
    expect(verdict([with_(INSTALL), reused, with_(other)])).toBe(other);
    expect(houseRules([with_(INSTALL), reused, with_(other)], new Set())).toEqual([INSTALL, other]);
    for (const wrong of [
      [with_(INSTALL), { ...refreshed, code: 'invalid_grant' }, with_(other)],
      [with_(INSTALL), reused, with_(other), with_(third)],
      [with_(INSTALL), reused, with_(other), with_(INSTALL)],
    ]) {
      expect(verdict(wrong)).toMatch(/^It changes its install ID/);
    }
    // What crashed before that is still that install's.
    const crash = request({
      ...{ asked: 'reportCrash', path: '/v1/game/crashes' },
      body: {
        ...{ crash_id: randomUUID(), game: 'horror', install_id: INSTALL, version: '1.2.0' },
        ...{ platform: 'windows', occurred_at: '2027-03-01T08:00:00Z' },
        signature_hash: 'c0'.repeat(32),
      },
    });
    expect(verdict([with_(INSTALL), reused, with_(other), crash])).toBe(other);
  });
});
