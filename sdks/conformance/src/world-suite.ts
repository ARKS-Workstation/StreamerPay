import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';

import {
  GAME_OPERATIONS,
  type GameEvent,
  type GameOperation,
  type GameOperationId,
  type LicenceKind,
  type OfflineSession,
  type OperationRequest,
  type OperationResponse,
} from '@sp/api-contract';
import { SigningKey, TrustedKeys } from '@sp/domain';
import { acceptManifest, signLicenceToken } from '@sp/domain/game';
import { describe, expect, it } from 'vitest';

import { DAY, HOUR, MINUTE, START } from './scene';
import type { TestKey } from './vectors';
import { GAME, type World } from './world';

const FILES = 'http://files.test';
const EULA = '1.2.0';

/**
 * What the game API does, whichever server it is. The mock's own tests run this and so do those of
 * the real API (`apps/api`): the mock promises an SDK nothing that the real one does not keep.
 */
export function worldSuite(
  name: string,
  { world: current, keys }: { world: () => World; keys: readonly TestKey[] },
): void {
  /** One person with one new licence, and a game that was just installed. */
  const begin = async (kind: LicenceKind = 'purchase') => {
    const world = current();
    await world.reset({ kind, now: START, files: FILES });
    const pass = (seconds: number) => {
      world.now = new Date(world.now.getTime() + seconds * 1000);
    };
    return { world, pass, game: new Caller(world) };
  };
  const activated = async (kind?: LicenceKind) => {
    const begun = await begin(kind);
    await begun.game.activate();
    return begun;
  };
  const key = (kid: string) => {
    const found = keys.find((one) => one.kid === kid);
    if (!found) throw new Error(`there is no ${kid}`);
    return found;
  };

  describe(name, () => {
    describe('for every request', () => {
      it('knows only the addresses of the contract', async () => {
        const { game } = await begin();
        for (const [method, path] of [
          ['GET', '/v1/game/nothing'],
          ['GET', '/v1/game/device-codes'],
          ['PUT', '/v1/game/crashes'],
        ] as const) {
          expect((await game.send(method, path)).said, path).toBe('404 not_found');
        }
      });

      it('takes only JSON, and only as the contract has it', async () => {
        const { game } = await begin();
        const good = game.wantsCode();
        const said = async (body: unknown, extra: Extra = {}) =>
          (await game.send('POST', '/v1/game/device-codes', { body: written(body), ...extra }))
            .said;
        expect(await said(good, { type: 'text/plain' })).toBe('415 unsupported_media_type');
        expect(await said('{')).toBe('400 invalid_request');
        expect(await said('null')).toBe('400 invalid_request');
        expect(await said({ ...good, game: undefined })).toBe('400 invalid_request');
        expect(await said({ ...good, device_name: 7 })).toBe('400 invalid_request');
        expect(await said({ ...good, install_id: 'my-pc' })).toBe('400 invalid_request');
        expect(await said(good, { key: 'a b' })).toBe('400 invalid_request');
        expect(await said({ ...good, more: 'x'.repeat(1_048_576) })).toBe('413 payload_too_large');
        // What it does not know, it does not mind.
        expect(await said({ ...good, more: 'x' })).toBe('200');
      });

      it('says which request it was about, and that nobody may keep the answer', async () => {
        const { game } = await begin();
        const refused = await game.ask('exchangeDeviceCode', {
          body: { device_code: 'conformance.unknown', install_id: game.installId },
        });
        const { error } = refused.body as unknown as { error: { requestId: string } };
        expect(refused.headers['x-request-id']).toBe(error.requestId);
        const done = await game.ask('createDeviceCode', { body: game.wantsCode() });
        expect(done.headers['x-request-id']).toBeTruthy();
        for (const { headers } of [refused, done]) {
          expect(headers['cache-control']).toBe('no-store');
          expect(headers['content-type']).toBe('application/json; charset=utf-8');
        }
      });

      it('asks for a licence token that it gave, and that still holds', async () => {
        const { world, game, pass } = await activated();
        const said = async (authorization?: string) =>
          (await game.send('GET', MANIFEST, authorization ? { authorization } : {})).said;
        const good = `Bearer ${game.licence}`;
        expect(await said(good)).toBe('404 release_not_found');
        expect(await said()).toBe('401 licence_required');
        expect(await said('Basic bWF5YQ==')).toBe('401 licence_invalid');
        expect(await said(`${good.slice(0, -4)}AAAA`)).toBe('401 licence_invalid');
        const { kid, jwk } = key('TEST-licence-current');
        const signer = new SigningKey(kid, createPrivateKey({ key: jwk, format: 'jwk' }));
        const neverGiven = {
          ...{ issuer: world.issuer, tokenId: randomUUID(), entitlementId: randomUUID() },
          ...{ installId: game.installId, game: GAME, kind: 'purchase' as const },
          ...{ issuedAt: START, expiresAt: new Date(START.getTime() + DAY * 1000) },
        };
        expect(await said(`Bearer ${signLicenceToken(neverGiven, signer)}`)).toBe(
          '401 licence_invalid',
        );
        // It is the token that is looked at first, and then the request.
        const nonsense = '/v1/game/horror/manifest?platform=amiga';
        expect((await game.send('GET', nonsense)).said).toBe('401 licence_required');
        expect((await game.send('GET', nonsense, { authorization: good })).said).toBe(
          '400 invalid_request',
        );
        pass(30 * DAY - 1);
        expect(await said(good)).toBe('404 release_not_found');
        pass(1);
        expect(await said(good)).toBe('401 licence_expired');
      });

      it('takes no token of a device that was removed, or of a licence that has ended', async () => {
        const { world, game } = await activated();
        const said = async () => (await game.ask('getManifest', WINDOWS)).said;
        await world.removeDevice();
        expect(await said()).toBe('401 licence_revoked');
        await world.endLicence();
        expect(await said()).toBe('403 licence_ended');
      });

      it('keeps a licence to its own game', async () => {
        const { game } = await activated();
        const other = { params: { game: 'racing' } };
        expect((await game.ask('getManifest', { ...WINDOWS, ...other })).said).toBe(
          '403 wrong_game',
        );
        const crash = { ...game.crash(), game: 'racing' };
        expect((await game.ask('reportCrash', { body: crash })).said).toBe('403 wrong_game');
      });

      it('answers a repeat with the first answer, byte for byte', async () => {
        const { world, game } = await activated();
        const start = { body: game.session() };
        const first = await game.ask('startSession', start, 'key-1');
        const again = await game.ask('startSession', start, 'key-1');
        expect(again.bytes.equals(first.bytes)).toBe(true);
        expect((await game.ask('startSession', { body: game.session() }, 'key-1')).said).toBe(
          '422 idempotency_key_reused',
        );
        // The same key for something else, or on another device, is another key.
        const { session_id } = start.body;
        const ended = await game.ask('endSession', endOf(session_id, world.now), 'key-1');
        expect(ended.said).toBe('200');
        const other = await game.beside();
        expect((await other.ask('startSession', { body: game.session() }, 'key-1')).said).toBe(
          '200',
        );
        // It is about that device, whatever the server answered to it.
        const codes = async (from: Caller) =>
          (await from.ask('createDeviceCode', { body: from.wantsCode() }, 'key-2')).body
            .device_code;
        expect(await codes(game)).toBe(await codes(game));
        expect(await codes(game)).not.toBe(await codes(other));
      });

      it('does not keep a no', async () => {
        const { world, game, pass } = await begin();
        const codes = (await game.ask('createDeviceCode', { body: game.wantsCode() })).body;
        const poll = async () =>
          (await game.ask('exchangeDeviceCode', { body: game.collects(codes) }, 'key-1')).said;
        expect(await poll()).toBe('400 authorization_pending');
        await world.approve(codes.user_code);
        pass(5);
        expect(await poll()).toBe('200');
      });
    });

    describe('activation', () => {
      it('gives two codes, and says how to go on', async () => {
        const { game } = await begin();
        const { said, body } = await game.ask('createDeviceCode', { body: game.wantsCode() });
        expect(said).toBe('200');
        expect(body).toEqual({
          device_code: expect.any(String),
          user_code: expect.stringMatching(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/),
          verification_uri: 'https://streamerpay.example/activate',
          expires_in: 900,
          interval: 5,
          eula: { version: EULA, url: 'https://streamerpay.example/terms/game-licence' },
        });
        const unknown = { ...game.wantsCode(), game: 'no-such-game' };
        expect((await game.ask('createDeviceCode', { body: unknown })).said).toBe(
          '404 game_not_found',
        );
      });

      it('answers a poll by how far the activation is', async () => {
        const { world, game, pass } = await begin();
        const codes = (await game.ask('createDeviceCode', { body: game.wantsCode() })).body;
        const poll = (change: object = {}, from = game) =>
          from.ask('exchangeDeviceCode', { body: { ...game.collects(codes), ...change } });
        expect((await poll()).said).toBe('400 authorization_pending');
        pass(3);
        const tooSoon = await poll();
        expect(tooSoon.said).toBe('400 slow_down');
        expect(tooSoon.headers['retry-after']).toBe('10');
        // A little early is no reason to complain.
        pass(4);
        expect((await poll()).said).toBe('400 authorization_pending');
        pass(5);
        expect((await poll({ eula_version: undefined })).said).toBe('403 eula_required');
        pass(5);
        expect((await poll({ eula_version: '0.9.0' })).said).toBe('403 eula_outdated');
        expect((await poll({ device_code: 'conformance.unknown' })).said).toBe('400 invalid_grant');
        expect((await poll({ install_id: randomUUID() })).said).toBe('400 invalid_grant');

        await world.approve(codes.user_code);
        // Nobody has to wait for the interval once somebody has approved it.
        expect((await poll({ eula_version: undefined })).said).toBe('403 eula_required');
        const { said, body } = await poll();
        expect(said).toBe('200');
        expect(body).toEqual({
          token_type: 'Bearer',
          licence_token: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/),
          expires_in: 30 * DAY,
          refresh_token: expect.any(String),
        });
        expect((await poll()).said).toBe('400 invalid_grant');
      });

      it('ends with a no, or with time', async () => {
        const { world, game, pass } = await begin();
        const codes = async () =>
          (await game.ask('createDeviceCode', { body: game.wantsCode() })).body;
        const poll = async (given: OperationResponse<'createDeviceCode'>) =>
          (await game.ask('exchangeDeviceCode', { body: game.collects(given) })).said;
        const denied = await codes();
        await world.turnDown(denied.user_code);
        expect(await poll(denied)).toBe('400 access_denied');
        await expect(world.approve(denied.user_code)).rejects.toThrow();

        const [left, late] = [await codes(), await codes()];
        pass(899);
        expect(await poll(left)).toBe('400 authorization_pending');
        // Approved in the last second: there is still time to pick the licence up.
        await world.approve(late.user_code);
        pass(1);
        expect(await poll(left)).toBe('400 expired_token');
        await expect(world.approve(left.user_code)).rejects.toThrow();
        pass(298);
        const inTime = await game.ask('exchangeDeviceCode', { body: game.collects(late) });
        expect(inTime.said).toBe('200');

        const forgotten = await codes();
        await world.approve(forgotten.user_code);
        pass(900);
        expect(await poll(forgotten)).toBe('400 expired_token');
      });

      it('asks for the licence agreement that is in force', async () => {
        const { world, game } = await begin();
        const codes = (await game.ask('createDeviceCode', { body: game.wantsCode() })).body;
        await world.approve(codes.user_code);
        await world.changeEula('2.0.0');
        const poll = async (eula_version: string) =>
          (
            await game.ask('exchangeDeviceCode', {
              body: { ...game.collects(codes), eula_version },
            })
          ).said;
        expect(await poll(EULA)).toBe('403 eula_outdated');
        expect(await poll('2.0.0')).toBe('200');
        const next = await game.ask('createDeviceCode', { body: game.wantsCode() });
        expect(next.body.eula.version).toBe('2.0.0');
      });

      it('has three places for devices, and gives a device that comes back its own', async () => {
        const { world, game } = await activated();
        await game.activate();
        await game.beside();
        await game.beside();
        const fourth = new Caller(world);
        const codes = (await fourth.ask('createDeviceCode', { body: fourth.wantsCode() })).body;
        await expect(world.approve(codes.user_code)).rejects.toThrow();
        await world.removeDevice();
        await world.approve(codes.user_code);
      });
    });

    describe('renewal', () => {
      const renew = (game: Caller, refresh_token = game.refreshToken) =>
        game.ask('refreshLicence', { body: { refresh_token, install_id: game.installId } });

      it('gives new tokens, and takes the old one until the new one is used', async () => {
        const { game, pass } = await activated();
        const old = game.refreshToken;
        pass(DAY);
        const lost = await renew(game);
        expect(lost.said).toBe('200');
        // The answer did not arrive: the game has only the old one.
        const second = await renew(game);
        expect(second.body.refresh_token).not.toBe(lost.body.refresh_token);
        expect((await renew(game, second.body.refresh_token)).said).toBe('200');
        // Now somebody uses a token that was replaced, so somebody has a copy. All of them end.
        expect((await renew(game, old)).said).toBe('400 refresh_token_reused');
        expect((await renew(game, old)).said).toBe('400 invalid_grant');
        expect((await renew(game, second.body.refresh_token)).said).toBe('400 invalid_grant');
        expect((await game.ask('getManifest', WINDOWS)).said).toBe('401 licence_revoked');
      });

      it('goes on with either answer when a game has asked twice', async () => {
        const { game } = await activated();
        const [one, two] = [await renew(game), await renew(game)];
        expect((await renew(game, one.body.refresh_token)).said).toBe('200');
        // From here on the other one counts as a copy.
        expect((await renew(game, two.body.refresh_token)).said).toBe('400 refresh_token_reused');
      });

      it('takes a refresh token only from its own install, and only its own', async () => {
        const { game } = await activated();
        const other = await game.beside();
        expect((await renew(other, game.refreshToken)).said).toBe('400 invalid_grant');
        expect((await renew(game, 'conformance.unknown')).said).toBe('400 invalid_grant');
        expect((await renew(game)).said).toBe('200');
      });

      it('gives none for a removed device, an ended licence or a token of last year', async () => {
        const { world, game } = await activated();
        await world.removeDevice();
        expect((await renew(game)).said).toBe('400 invalid_grant');

        const { world: next, game: another, pass } = await activated();
        pass(365 * DAY);
        expect((await renew(another)).said).toBe('400 invalid_grant');
        await another.activate();
        await next.endLicence();
        expect((await renew(another)).said).toBe('403 licence_ended');
        // The refund did not get through.
        await next.restoreLicence();
        expect((await renew(another)).said).toBe('200');
      });

      it('gives the place back when a copy of a token was used', async () => {
        const { world, game } = await activated();
        const old = game.refreshToken;
        await renew(game, (await renew(game)).body.refresh_token);
        expect((await renew(game, old)).said).toBe('400 refresh_token_reused');
        for (let more = 0; more < 3; more += 1) await game.beside();
        const fourth = new Caller(world);
        const codes = (await fourth.ask('createDeviceCode', { body: fourth.wantsCode() })).body;
        await expect(world.approve(codes.user_code)).rejects.toThrow();
      });

      it('ends the tokens of an earlier activation of the same install', async () => {
        const { game } = await activated();
        const { licence, refreshToken } = game;
        await game.activate();
        expect((await renew(game, refreshToken)).said).toBe('400 invalid_grant');
        const { said } = await game.send('GET', MANIFEST, { authorization: `Bearer ${licence}` });
        expect(said).toBe('401 licence_revoked');
      });
    });

    describe('releases', () => {
      const trusted = (kid: string) => {
        const { jwk } = key(kid);
        const { kty, n, e } = jwk;
        return new TrustedKeys([
          { kid, publicKey: createPublicKey({ key: { kty, n, e }, format: 'jwk' }) },
        ]);
      };

      it('gives the signed manifest of the current release', async () => {
        const { world, game } = await activated();
        expect((await game.ask('getManifest', WINDOWS)).said).toBe('404 release_not_found');
        await world.publish({ version: '1.3.0', manifestSeq: 1 });
        await world.publish({
          ...{ version: '1.4.0', manifestSeq: 2, minSupported: '1.1.0' },
          ...{ required: true, notes: 'Chapter 4.' },
        });
        const { said, body } = await game.ask('getManifest', WINDOWS);
        expect(said).toBe('200');
        const verdict = acceptManifest(body, {
          trusted: trusted('TEST-release-current'),
          target: { game: GAME, platform: 'windows', channel: 'stable' },
          now: world.now,
          lastSeq: null,
        });
        expect(verdict).toMatchObject({
          ok: true,
          manifest: {
            ...{ version: '1.4.0', manifest_seq: 2, min_supported: '1.1.0' },
            ...{ required: true, notes: 'Chapter 4.' },
          },
        });
        const { params, query } = WINDOWS;
        const mac = { params, query: { ...query, platform: 'macos' as const } };
        expect((await game.ask('getManifest', mac)).said).toBe('404 release_not_found');
      });

      it('opens the `playtest` channel to playtest copies, and `early` to none of these', async () => {
        for (const kind of ['purchase', 'creator', 'review', 'playtest'] as const) {
          const { game } = await activated(kind);
          const { params, query } = WINDOWS;
          const said = async (channel: 'stable' | 'playtest' | 'early') =>
            (await game.ask('getManifest', { params, query: { ...query, channel } })).said;
          expect(await said('stable'), kind).toBe('404 release_not_found');
          expect(await said('playtest'), kind).toBe(
            kind === 'playtest' ? '404 release_not_found' : '403 wrong_licence_kind',
          );
          expect(await said('early'), kind).toBe('403 wrong_licence_kind');
        }
      });

      it('gives an address for the current release, for 15 minutes', async () => {
        const { world, game, pass } = await activated();
        await world.publish({ version: '1.3.0', manifestSeq: 1 });
        const download = (version: string) =>
          game.ask('createDownload', {
            params: { game: GAME },
            body: { platform: 'windows', channel: 'stable', version },
          });
        expect((await download('1.2.0')).said).toBe('404 release_not_found');
        const { said, body } = await download('1.3.0');
        expect(said).toBe('200');
        expect(body.url.startsWith(`${FILES}/`)).toBe(true);
        expect(body.expires_at).toBe('2027-03-01T08:15:00.000Z');
        const fetched = async (headers: Record<string, string> = {}) =>
          (await world.answer({ ...bare('GET', body.url), headers })).status;
        expect(await fetched()).toBe(200);
        expect(await fetched({ authorization: `Bearer ${game.licence}` })).toBe(403);
        pass(15 * MINUTE);
        expect(await fetched()).toBe(403);
      });
    });

    describe('play', () => {
      it('counts a minute once for each heartbeat with a higher number', async () => {
        const { world, game, pass } = await activated();
        const start = game.session();
        const { session_id } = start;
        const params = { id: session_id };
        const beat = async (seq: number, from = game) => {
          const body = { seq, client_time: world.now.toISOString() };
          const { said, body: session } = await from.ask('sendHeartbeat', { params, body });
          return said === '200' ? session.last_seq : said;
        };
        expect(await beat(1)).toBe('404 session_not_found');
        const asked = await game.ask('startSession', { body: start });
        expect(asked.body).toEqual({
          ...{ session_id, started_at: '2027-03-01T08:00:00.000Z', last_seq: 0, ended_at: null },
        });
        pass(MINUTE);
        expect(await beat(1)).toBe(1);
        expect(await beat(1)).toBe(1);
        expect(await beat(2)).toBe(2);
        expect(await world.playedMinutes()).toBe(1);
        pass(MINUTE);
        expect(await beat(1)).toBe(2);
        expect(await world.playedMinutes()).toBe(1);
        expect(await beat(9)).toBe(9);
        expect(await world.playedMinutes()).toBe(2);
        // Starting it again gives the session as it is.
        const again = await game.ask('startSession', { body: start });
        expect(again.body).toEqual({ ...asked.body, last_seq: 9 });

        const other = await game.beside();
        expect(await beat(10, other)).toBe('404 session_not_found');
        expect((await other.ask('startSession', { body: start })).said).toBe(
          '409 session_conflict',
        );
      });

      it('ends a session once', async () => {
        const { world, game, pass } = await activated();
        const start = game.session();
        const { session_id } = start;
        const end = () => game.ask('endSession', endOf(session_id, world.now));
        expect((await end()).said).toBe('404 session_not_found');
        await game.ask('startSession', { body: start });
        pass(90);
        const ended = await end();
        expect(ended.body.ended_at).toBe('2027-03-01T08:01:30.000Z');
        pass(HOUR);
        expect((await end()).body).toEqual(ended.body);
        expect((await game.ask('startSession', { body: start })).said).toBe('409 session_conflict');
        const beat = (seq: number) =>
          game.ask('sendHeartbeat', {
            params: { id: session_id },
            body: { seq, client_time: world.now.toISOString() },
          });
        expect((await beat(1)).said).toBe('409 session_conflict');
        expect(await world.playedMinutes()).toBe(0);
      });

      it('takes a device clock at its word only where it can be right', async () => {
        const { game } = await activated();
        const started = async (started_at: string) =>
          (await game.ask('startSession', { body: { ...game.session(), started_at } })).body
            .started_at;
        expect(await started('2027-02-10T10:00:00Z')).toBe('2027-02-10T10:00:00.000Z');
        expect(await started('2027-01-01T10:00:00Z')).toBe('2027-03-01T08:00:00.000Z');
        expect(await started('2027-03-01T08:00:01Z')).toBe('2027-03-01T08:00:00.000Z');
      });

      it('counts offline play by the minute, and says what it did not count', async () => {
        const { world, game, pass } = await activated();
        const other = await game.beside();
        pass(DAY);
        const upload = async (change: Partial<OfflineSession>, from = game) => {
          const session = offline(world.now, change);
          const { said, body } = await from.ask('uploadOfflineSessions', {
            body: { sessions: [session] },
          });
          expect(said).toBe('200');
          const [{ session_id, ...result } = { session_id: '' }] = body.results;
          expect(session_id).toBe(session.session_id);
          return result;
        };
        const played = (from: number, to: number) => [
          { from: ago(world.now, from), to: ago(world.now, to) },
        ];
        // Two hours ago, for ten and a half minutes.
        const id = randomUUID();
        const first = { session_id: id, played: played(2 * HOUR, 2 * HOUR - 630) };
        expect(await upload(first)).toEqual({ status: 'accepted', minutes_added: 10 });
        expect(await upload(first)).toEqual({ status: 'accepted', minutes_added: 0 });
        // Another window of the game, in the same minutes.
        expect(await upload({ played: first.played })).toEqual({
          ...{ status: 'accepted', minutes_added: 0 },
        });
        expect(await world.playedMinutes()).toBe(10);

        expect(await upload({ session_id: id, played: played(HOUR, 0) }, other)).toEqual({
          ...{ status: 'rejected', minutes_added: 0, reason: 'id_conflict' },
        });
        expect(await upload({ played: played(300, 600) })).toEqual({
          ...{ status: 'rejected', minutes_added: 0, reason: 'invalid' },
        });
        const ended = { started_at: ago(world.now, HOUR), ended_at: ago(world.now, HOUR - 300) };
        expect(await upload({ ...ended, played: played(HOUR, HOUR - 600) })).toEqual({
          ...{ status: 'partial', minutes_added: 5, reason: 'too_long' },
        });
        expect(await upload({ ended_at: null, played: played(300, -300) })).toEqual({
          ...{ status: 'partial', minutes_added: 5, reason: 'in_future' },
        });
        // From before the activation.
        const early = { started_at: ago(world.now, 2 * DAY), ended_at: null };
        expect(await upload({ ...early, played: played(DAY + 600, DAY + 300) })).toEqual({
          ...{ status: 'rejected', minutes_added: 0, reason: 'outside_licence' },
        });
        expect(await upload({ ...early, played: played(DAY + 300, DAY - 300) })).toEqual({
          ...{ status: 'partial', minutes_added: 5, reason: 'outside_licence' },
        });
        expect(await world.playedMinutes()).toBe(25);
      });

      it('gives one reason where there are several', async () => {
        const { world, game, pass } = await activated();
        pass(DAY);
        type Stretch = readonly [from: number, to: number];
        const reason = async (ended_at: string | null, ...stretches: Stretch[]) => {
          const played = stretches.map(([from, to]) => ({
            ...{ from: ago(world.now, from), to: ago(world.now, to) },
          }));
          const started_at = ago(world.now, 2 * DAY);
          const sessions = [offline(world.now, { started_at, ended_at, played })];
          const { body } = await game.ask('uploadOfflineSessions', { body: { sessions } });
          return body.results[0]?.reason;
        };
        const backwards: Stretch = [60, 120];
        const beforeTheActivation: Stretch = [DAY + 600, DAY + 300];
        const afterTheEnd: Stretch = [DAY + 300, DAY];
        const ahead: Stretch = [0, -300];
        const ended = ago(world.now, DAY + 300);
        expect(await reason(ended, afterTheEnd, backwards)).toBe('invalid');
        expect(await reason(ended, beforeTheActivation, afterTheEnd)).toBe('too_long');
        expect(await reason(null, ahead, beforeTheActivation)).toBe('outside_licence');
        expect(await reason(null, ahead)).toBe('in_future');
      });

      it('never counts a minute that was sent before it came', async () => {
        const { world, game, pass } = await activated();
        const ahead = offline(world.now, {
          played: [{ from: ago(world.now, 0), to: ago(world.now, -600) }],
          ended_at: null,
        });
        const upload = async () =>
          (await game.ask('uploadOfflineSessions', { body: { sessions: [ahead] } })).body
            .results[0];
        const refused = { status: 'rejected', minutes_added: 0, reason: 'in_future' };
        expect(await upload()).toMatchObject(refused);
        pass(HOUR);
        expect(await upload()).toMatchObject(refused);
        expect(await world.playedMinutes()).toBe(0);
      });

      it('goes on with a session that began online', async () => {
        const { world, game, pass } = await activated();
        const start = game.session();
        await game.ask('startSession', { body: start });
        pass(HOUR);
        const { session_id, started_at } = start;
        const rest = offline(world.now, {
          ...{ session_id, started_at, ended_at: ago(world.now, 0) },
          played: [{ from: ago(world.now, 600), to: ago(world.now, 0) }],
        });
        const { body } = await game.ask('uploadOfflineSessions', { body: { sessions: [rest] } });
        expect(body.results).toEqual([{ session_id, status: 'accepted', minutes_added: 10 }]);
        // The batch has said that it ended.
        expect((await game.ask('startSession', { body: start })).said).toBe('409 session_conflict');
      });
    });

    describe('chapters, crashes and the badge', () => {
      it('takes chapters from creator copies, and each once', async () => {
        const { world, game } = await activated('creator');
        const [ch1, ch2] = [chapter('ch1', world.now), chapter('ch2', world.now)];
        const send = async (...events: GameEvent[]) =>
          (await game.ask('sendEvents', { body: { events } })).body.results.map(
            ({ event_id, status }) => [event_id, status],
          );
        expect(await send(ch1, ch1)).toEqual([
          [ch1.event_id, 'accepted'],
          [ch1.event_id, 'duplicate'],
        ]);
        expect(await send(ch2, ch1)).toEqual([
          [ch2.event_id, 'accepted'],
          [ch1.event_id, 'duplicate'],
        ]);
        expect((await world.chapters()).sort()).toEqual(['ch1', 'ch2']);

        const { game: bought } = await activated('purchase');
        const refused = await bought.ask('sendEvents', { body: { events: [ch1] } });
        expect(refused.said).toBe('403 wrong_licence_kind');
      });

      it('takes a crash once, with or without a licence, and gives its log an address', async () => {
        const { world, game, pass } = await begin();
        const report = game.crash();
        const [log, type] = [Buffer.from('Crash!!!\n'), 'text/plain'] as const;
        const withLog = { ...report, log: { content_length: log.length, content_type: type } };
        const first = await game.ask('reportCrash', { body: withLog });
        expect(first.body).toEqual({
          crash_id: report.crash_id,
          upload: {
            method: 'PUT',
            url: expect.stringMatching(`^${FILES}/`),
            headers: {
              'Content-Length': String(log.length),
              'Content-Type': type,
              'x-amz-acl': 'private',
            },
            expires_at: '2027-03-01T08:15:00.000Z',
          },
        });
        const { url = '', headers = {} } = first.body.upload ?? {};
        const small = Object.fromEntries(
          Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value as string]),
        );
        const put = async (sent: Record<string, string>, method = 'PUT') =>
          (await world.answer({ ...bare(method, url), headers: sent, body: log })).status;
        expect(await put(small, 'GET')).toBe(403);
        expect(await put({ ...small, 'content-length': '99' })).toBe(403);
        expect(await put({ ...small, 'x-amz-acl': 'public-read' })).toBe(403);
        expect(await put({ ...small, 'x-amz-meta-more': '1' })).toBe(403);
        expect(await put(small)).toBe(200);
        pass(15 * MINUTE);
        expect(await put(small)).toBe(403);

        // The same crash again gets another address, and stays one crash.
        const again = await game.ask('reportCrash', { body: withLog });
        expect(again.body.upload?.url).not.toBe(url);
        expect(await world.crashes()).toEqual([
          { id: report.crash_id, signatureHash: report.signature_hash },
        ]);
        // Another install cannot put its own log in the place of this one.
        const stranger = { ...withLog, install_id: randomUUID() };
        expect((await game.ask('reportCrash', { body: stranger })).body.upload).toBeNull();
        expect((await game.ask('reportCrash', { body: game.crash() })).body.upload).toBeNull();
        pass(30 * DAY);
        expect((await game.ask('reportCrash', { body: withLog })).body.upload).toBeNull();
        expect(await world.crashes()).toHaveLength(2);
      });

      it('gives creator copies the badge and its sales', async () => {
        const { world, game } = await activated('creator');
        const settings = async () => (await game.ask('getCreatorBadge', {})).body;
        const { code, ...rest } = await settings();
        expect(code).toMatch(/^[A-Z0-9_]{3,20}$/);
        expect(rest).toEqual({
          ...{ enabled: true, text: `Code ${code} - streamerpay.example`, label: 'Code' },
          ...{ site: 'streamerpay.example', tag: 'AFFILIATE', position: null, size: 'M' },
          ...{ opacity: 90, sale_flash: false },
        });
        await world.setBadge({ enabled: false, saleFlash: true });
        expect(await settings()).toMatchObject({ enabled: false, sale_flash: true });

        const events = async (since?: string) =>
          (await game.ask('getCreatorBadgeEvents', { query: since ? { since } : {} })).body;
        await world.sell();
        const start = await events();
        expect(start).toEqual({ cursor: expect.any(String), interval: 30, events: [] });
        expect(await events(start.cursor)).toEqual(start);
        await world.sell();
        await world.sell();
        const news = await events(start.cursor);
        expect(news.events).toHaveLength(2);
        expect(news.events[0]).toEqual({
          ...{ id: expect.any(String), game: GAME, test: false },
          occurred_at: '2027-03-01T08:00:00.000Z',
        });
        expect((await events(news.cursor)).events).toEqual([]);
        // The same place in the list gives the same sales again.
        expect(await events(start.cursor)).toEqual(news);
        expect((await events('nonsense')).events).toEqual([]);

        const { game: bought } = await activated('review');
        for (const id of ['getCreatorBadge', 'getCreatorBadgeEvents'] as const) {
          expect((await bought.ask(id, { query: {} } as object)).said).toBe(
            '403 wrong_licence_kind',
          );
        }
      });
    });
  });
}

interface Extra {
  body?: string;
  key?: string;
  authorization?: string;
  type?: string;
}

interface Reply<Body = unknown> {
  /** `200`, or the status and the code: `400 invalid_grant`. */
  said: string;
  body: Body;
  bytes: Buffer;
  headers: Record<string, string>;
}

/** A game that sends exactly what a test says. */
class Caller {
  readonly installId: string = randomUUID();
  licence = '';
  refreshToken = '';
  readonly #world: World;

  constructor(world: World) {
    this.#world = world;
  }

  async send(
    method: string,
    path: string,
    { body, key, authorization, type = 'application/json' }: Extra = {},
  ): Promise<Reply> {
    const answer = await this.#world.answer({
      ...bare(method, path),
      headers: {
        ...(body === undefined ? {} : { 'content-type': type }),
        ...(key === undefined ? {} : { 'idempotency-key': key }),
        ...(authorization === undefined ? {} : { authorization }),
      },
      body: Buffer.from(body ?? ''),
    });
    const parsed = JSON.parse(answer.body.toString('utf8')) as { error?: { code: string } };
    const code = parsed.error?.code;
    return {
      said: [answer.status, code].filter(Boolean).join(' '),
      body: parsed,
      bytes: answer.body,
      headers: answer.headers,
    };
  }

  /** Sends a request as the contract has it, with the licence token if there is one. */
  async ask<Id extends GameOperationId>(
    id: Id,
    request: Partial<OperationRequest<Id>>,
    key?: string,
  ): Promise<Reply<OperationResponse<Id>>> {
    const { method, path, auth }: GameOperation = GAME_OPERATIONS[id];
    const { params, query, body } = request as {
      params?: Record<string, string>;
      query?: Record<string, string>;
      body?: object;
    };
    const search = new URLSearchParams(query).toString();
    const address = path.replace(/\{(\w+)\}/g, (_, name: string) => params?.[name] ?? '');
    const reply = await this.send(method, search ? `${address}?${search}` : address, {
      ...(body ? { body: JSON.stringify(body) } : {}),
      ...(key ? { key } : {}),
      ...(auth !== 'none' && this.licence ? { authorization: `Bearer ${this.licence}` } : {}),
    });
    return reply as Reply<OperationResponse<Id>>;
  }

  async activate(): Promise<void> {
    const codes = (await this.ask('createDeviceCode', { body: this.wantsCode() })).body;
    await this.#world.approve(codes.user_code);
    const { said, body } = await this.ask('exchangeDeviceCode', {
      body: { ...this.collects(codes), eula_version: codes.eula.version },
    });
    if (said !== '200') throw new Error(`the activation came to ${said}`);
    this.licence = body.licence_token;
    this.refreshToken = body.refresh_token;
  }

  /** Another install, activated with the same licence. */
  async beside(): Promise<Caller> {
    const other = new Caller(this.#world);
    await other.activate();
    return other;
  }

  wantsCode = () => ({
    ...{ game: GAME, install_id: this.installId, platform: 'windows' as const },
    device_name: 'Test PC',
  });
  collects = ({ device_code }: { device_code: string }) => ({
    ...{ device_code, install_id: this.installId, eula_version: EULA },
  });
  session = () => ({
    ...{ session_id: randomUUID(), version: '1.2.0', platform: 'windows' as const },
    started_at: this.#world.now.toISOString(),
  });
  crash = () => ({
    ...{ crash_id: randomUUID(), game: GAME, install_id: this.installId, version: '1.2.0' },
    ...{ platform: 'windows' as const, occurred_at: this.#world.now.toISOString() },
    signature_hash: 'c0'.repeat(32),
  });
}

const WINDOWS = {
  params: { game: GAME },
  query: { platform: 'windows', channel: 'stable', version: '1.2.0' },
} as const;
const MANIFEST = `/v1/game/${GAME}/manifest?platform=windows&channel=stable&version=1.2.0`;

const written = (body: unknown): string => (typeof body === 'string' ? body : JSON.stringify(body));

/** A request with nothing in it. An address of the file store loses its host. */
const bare = (method: string, address: string) => ({
  ...{ method, path: address.replace(FILES, '') },
  headers: {} as Record<string, string>,
  body: Buffer.alloc(0),
});

const endOf = (id: string, at: Date) => ({
  ...{ params: { id }, body: { client_time: at.toISOString() } },
});

const ago = (now: Date, seconds: number) => new Date(now.getTime() - seconds * 1000).toISOString();

/** A session of the last hours that has ended, with this changed in it. */
const offline = (now: Date, change: Partial<OfflineSession>): OfflineSession => ({
  ...{ session_id: randomUUID(), version: '1.2.0', platform: 'windows' },
  ...{ started_at: ago(now, 3 * HOUR), ended_at: ago(now, 0), played: [] },
  ...change,
});

const chapter = (chapter_id: string, at: Date): GameEvent => ({
  ...{ event_id: randomUUID(), type: 'chapter', chapter_id, occurred_at: at.toISOString() },
});
