import { createHash, createPrivateKey, randomUUID } from 'node:crypto';

import {
  GAME_ERRORS,
  GAME_OPERATIONS,
  IDEMPOTENCY_KEY_PATTERN,
  type GameErrorCode,
  type GameOperation,
  type GameOperationId,
  type LicenceKind,
  type OfflineSession,
  type OperationRequest,
  type OperationResponse,
  type PlaySession,
  type RejectReason,
  type SessionResult,
  type SignedManifest,
  type TokenResponse,
} from '@sp/api-contract';
import {
  BADGE_EVENTS_AT_ONCE,
  BADGE_OPACITY,
  BADGE_POLL_SECONDS,
  CRASH_UPLOAD_MINUTES,
  DEVICE_CODE_PICKUP_SECONDS,
  DEVICE_CODE_POLL_LEEWAY_SECONDS,
  DEVICE_CODE_POLL_SECONDS,
  DEVICE_CODE_SECONDS,
  DOWNLOAD_URL_MINUTES,
  LICENCE_TOKEN_DAYS,
  MAX_ACTIVE_DEVICES,
  OFFLINE_QUEUE_DAYS,
  REFRESH_TOKEN_DAYS,
} from '@sp/config';
import { BADGE_DISCLOSURE, newOpaqueToken, newUserCode, SigningKey, TrustedKeys } from '@sp/domain';
import { buildManifest, signLicenceToken, signManifest, verifyLicenceToken } from '@sp/domain/game';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

import { FileStore } from './files';
import { findOperation } from './routes';
import type { TestKey } from './vectors';
import {
  GAME,
  type PublishedRelease,
  type WireAnswer,
  type WireRequest,
  type World,
} from './world';

/** What the mock refuses with: one of the contract's errors. */
class Refusal extends Error {
  constructor(
    readonly code: GameErrorCode,
    { retryAfterSeconds, message }: { retryAfterSeconds?: number; message?: string } = {},
  ) {
    super(message ?? GAME_ERRORS[code].message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
  readonly retryAfterSeconds: number | undefined;
}

/** Whose licence token a request carries. */
interface Holder {
  tokenId: string;
  installId: string;
}

type Handlers = {
  [Id in GameOperationId]: (
    call: OperationRequest<Id> & { holder: Holder | null },
  ) => OperationResponse<Id> | Promise<OperationResponse<Id>>;
};

interface DeviceCode {
  userCode: string;
  installId: string;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
  expiresAt: number;
  approvedAt: number;
  polledAt: number | null;
}

interface LicenceToken {
  installId: string;
  from: number;
  until: number;
  revoked: boolean;
}

interface RefreshToken {
  installId: string;
  until: number;
  used: boolean;
  superseded: boolean;
  revoked: boolean;
}

interface Crash {
  installId: string;
  signatureHash: string;
  log: string | null;
  reportedAt: number;
}

interface Session {
  installId: string;
  startedAt: Date;
  endedAt: Date | null;
  lastSeq: number;
  /** Minutes since 1970 that count. */
  covered: Set<number>;
  /** Those that were told before they had come. They never count. */
  ahead: Set<number>;
}

const MINUTE = 60_000;
const DAY = 86_400_000;
const BODY_LIMIT = 1_048_576;
const SITE = 'streamerpay.example';
const CODE = 'MAYA';

/**
 * A stand-in for the game API, v1, with the world around it, all in memory (plan 8.6). It takes and
 * gives what the contract says, keeps the rules of the real API, and signs with the TEST keys. The
 * scenarios run against both, which shows that they do the same (`apps/api`).
 *
 * It has no rate limits. A scenario that needs an answer like that puts it on the wire.
 */
export class MockWorld implements World {
  readonly issuer = 'streamerpay-test';
  readonly #licenceKey: SigningKey;
  readonly #releaseKey: SigningKey;
  readonly #files = new FileStore();
  #now: Date | null = null;

  #licence: { id: string; kind: LicenceKind; status: 'active' | 'ended' } = newLicence('purchase');
  #eula = eulaOf('1.2.0');
  #release: { version: string; signed: SignedManifest } | null = null;
  #badge = { enabled: true, saleFlash: false };
  #sales: Date[] = [];
  #codes = new Map<string, DeviceCode>();
  #devices = new Set<string>();
  #tokens = new Map<string, LicenceToken>();
  #refreshTokens = new Map<string, RefreshToken>();
  #sessions = new Map<string, Session>();
  #events = new Map<string, string>();
  #crashes = new Map<string, Crash>();
  #kept = new Map<string, { hash: string; body: Buffer }>();

  constructor(keys: readonly TestKey[]) {
    const signer = (kid: string) => {
      const found = keys.find((key) => key.kid === kid);
      if (!found) throw new Error(`there is no ${kid}`);
      return new SigningKey(kid, createPrivateKey({ key: found.jwk, format: 'jwk' }));
    };
    this.#licenceKey = signer('TEST-licence-current');
    this.#releaseKey = signer('TEST-release-current');
  }

  /** The clock on the wall, until somebody sets this one. */
  get now(): Date {
    return this.#now ?? new Date();
  }
  set now(to: Date) {
    this.#now = to;
  }

  // -------------------------------------------------------------------------------------------
  // The people

  /** Without a time, the clock on the wall counts again. */
  async reset({
    kind,
    now,
    files,
  }: {
    kind: LicenceKind;
    now: Date | null;
    files: string;
  }): Promise<void> {
    this.#now = now;
    this.#files.base = files;
    this.#licence = newLicence(kind);
    this.#eula = eulaOf('1.2.0');
    this.#release = null;
    this.#badge = { enabled: true, saleFlash: false };
    this.#sales = [];
    for (const held of [
      this.#codes,
      this.#devices,
      this.#tokens,
      this.#refreshTokens,
      this.#sessions,
      this.#events,
      this.#crashes,
      this.#kept,
    ]) {
      held.clear();
    }
  }

  async approve(userCode: string): Promise<void> {
    const code = this.#waiting(userCode);
    if (this.#licence.status !== 'active')
      throw new Error('there is no licence to approve it with');
    const others = [...this.#devices].filter((installId) => installId !== code.installId);
    if (others.length >= MAX_ACTIVE_DEVICES) throw new Error('every device place is taken');
    this.#devices.add(code.installId);
    code.status = 'approved';
    code.approvedAt = this.now.getTime();
  }

  async turnDown(userCode: string): Promise<void> {
    this.#waiting(userCode).status = 'denied';
  }

  #waiting(userCode: string): DeviceCode {
    const code = [...this.#codes.values()].find(
      (one) => one.userCode === userCode && one.status === 'pending',
    );
    if (!code || this.now.getTime() >= code.expiresAt) {
      throw new Error(`no activation waits under ${userCode}`);
    }
    return code;
  }

  async removeDevice(): Promise<void> {
    for (const installId of this.#devices) this.#endTokens(installId);
    this.#devices.clear();
  }

  async endLicence(): Promise<void> {
    this.#licence.status = 'ended';
  }

  async restoreLicence(): Promise<void> {
    this.#licence.status = 'active';
  }

  async changeEula(version: string): Promise<void> {
    this.#eula = eulaOf(version);
  }

  async publish(release: PublishedRelease): Promise<void> {
    const { version, manifestSeq, required = false, minSupported = '1.0.0', notes = '' } = release;
    const manifest = buildManifest({
      ...{ game: GAME, platform: 'windows', channel: 'stable' },
      ...{ version, manifestSeq, required, minSupported, notes },
      size: 1_000_000,
      sha256: 'ab'.repeat(32),
      issuedAt: this.now,
      expiresAt: new Date(this.now.getTime() + 365 * DAY),
    });
    this.#release = { version, signed: signManifest(manifest, this.#releaseKey) };
  }

  async setBadge(settings: { enabled: boolean; saleFlash: boolean }): Promise<void> {
    this.#badge = settings;
  }

  async sell(): Promise<void> {
    this.#sales.push(this.now);
  }

  async playedMinutes(): Promise<number> {
    return this.#played().size;
  }

  async chapters(): Promise<string[]> {
    return [...this.#events.values()];
  }

  async crashes(): Promise<{ id: string; signatureHash: string }[]> {
    return [...this.#crashes].map(([id, { signatureHash }]) => ({ id, signatureHash }));
  }

  // -------------------------------------------------------------------------------------------
  // The API

  async answer(request: WireRequest): Promise<WireAnswer> {
    const { pathname, searchParams } = new URL(request.path, 'http://mock');
    if (!pathname.startsWith('/v1/')) return this.#files.answer(request, this.now);
    const route = findOperation(request.method, pathname);
    if (!route) return refuse(404, 'not_found', 'No such endpoint.');
    try {
      const body = await this.#operate(route, Object.fromEntries(searchParams), request);
      return { status: 200, headers: { ...JSON_HEADERS, 'x-request-id': randomUUID() }, body };
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      const { code, message, retryAfterSeconds } = error;
      return refuse(GAME_ERRORS[code].status, code, message, retryAfterSeconds);
    }
  }

  /** In the order of the real API: the licence, the body, the game, and then a repeat. */
  async #operate(
    { id, params }: { id: GameOperationId; params: Record<string, string> },
    query: Record<string, string>,
    { method, path, headers, body: bytes }: WireRequest,
  ): Promise<Buffer> {
    const operation: GameOperation = GAME_OPERATIONS[id];
    const holder = this.#readLicence(operation, headers.authorization);
    const body = operation.body ? readJson(headers['content-type'], bytes) : undefined;
    const call = { params, query, body };
    for (const [name, part] of [
      ['params', 'params'],
      ['query', 'querystring'],
      ['body', 'body'],
    ] as const) {
      const schema = operation[name];
      if (schema) insist(schema, call[name], part);
    }
    const key = operation.method === 'POST' ? headers['idempotency-key'] : undefined;
    if (key !== undefined && !new RegExp(IDEMPOTENCY_KEY_PATTERN).test(key)) {
      throw new Refusal('invalid_request', {
        message: 'headers/idempotency-key must match pattern',
      });
    }
    for (const named of [params, body] as ({ game?: string } | undefined)[]) {
      if (holder && named?.game !== undefined && named.game !== GAME)
        throw new Refusal('wrong_game');
    }

    const caller =
      (body as { install_id?: string } | undefined)?.install_id?.toLowerCase() ??
      `${holder?.installId}`;
    const name = key === undefined ? null : JSON.stringify([id, caller, key]);
    const hash = createHash('sha256').update(`${method} ${path}\n`).update(bytes).digest('hex');
    const kept = name === null ? undefined : this.#kept.get(name);
    if (kept) {
      if (kept.hash !== hash) throw new Refusal('idempotency_key_reused');
      return kept.body;
    }
    const handle = this.#handlers[id] as (call: unknown) => object | Promise<object>;
    const result = await handle({ ...call, holder });
    const [problem] = Value.Errors(operation.response, result);
    if (problem)
      throw new Error(`${id} broke the contract: ${problem.instancePath} ${problem.message}`);
    const text = Buffer.from(JSON.stringify(result));
    if (name !== null) this.#kept.set(name, { hash, body: text });
    return text;
  }

  #readLicence({ auth }: GameOperation, authorization: string | undefined): Holder | null {
    if (auth === 'none') return null;
    if (authorization === undefined) {
      if (auth === 'licence_optional') return null;
      throw new Refusal('licence_required');
    }
    const [, token = ''] = /^Bearer +([^ ]+) *$/i.exec(authorization) ?? [];
    const verdict = verifyLicenceToken(token, {
      trusted: new TrustedKeys([this.#licenceKey]),
      issuer: this.issuer,
      now: this.now,
    });
    if (!verdict.ok) {
      throw new Refusal(verdict.reason === 'expired' ? 'licence_expired' : 'licence_invalid');
    }
    const { jti: tokenId, install_id: installId } = verdict.claims;
    const given = this.#tokens.get(tokenId);
    if (!given) throw new Refusal('licence_invalid');
    if (this.#licence.status === 'ended') throw new Refusal('licence_ended');
    if (given.revoked) throw new Refusal('licence_revoked');
    if (auth === 'creator_licence' && this.#licence.kind !== 'creator') {
      throw new Refusal('wrong_licence_kind');
    }
    return { tokenId, installId };
  }

  readonly #handlers: Handlers = {
    createDeviceCode: ({ body }) => {
      if (body.game !== GAME) throw new Refusal('game_not_found');
      const { token: deviceCode } = newOpaqueToken('device_code');
      const userCode = newUserCode();
      this.#codes.set(deviceCode, {
        userCode,
        installId: body.install_id.toLowerCase(),
        status: 'pending',
        expiresAt: this.now.getTime() + DEVICE_CODE_SECONDS * 1000,
        approvedAt: 0,
        polledAt: null,
      });
      return {
        device_code: deviceCode,
        user_code: userCode,
        verification_uri: `https://${SITE}/activate`,
        expires_in: DEVICE_CODE_SECONDS,
        interval: DEVICE_CODE_POLL_SECONDS,
        eula: this.#eula,
      };
    },

    exchangeDeviceCode: ({ body }) => {
      const now = this.now.getTime();
      const installId = body.install_id.toLowerCase();
      const code = this.#codes.get(body.device_code);
      if (!code || code.installId !== installId || code.status === 'consumed') {
        throw new Refusal('invalid_grant');
      }
      if (code.status === 'denied') throw new Refusal('access_denied');
      const agreed = () => {
        if (body.eula_version === undefined) throw new Refusal('eula_required');
        if (body.eula_version !== this.#eula.version) throw new Refusal('eula_outdated');
      };
      if (code.status === 'approved') {
        const pickup = code.approvedAt + DEVICE_CODE_PICKUP_SECONDS * 1000;
        if (now >= Math.max(code.expiresAt, pickup)) throw new Refusal('expired_token');
        agreed();
        if (this.#licence.status === 'ended') throw new Refusal('licence_ended');
        if (!this.#devices.has(installId)) throw new Refusal('invalid_grant');
        this.#endTokens(installId);
        code.status = 'consumed';
        return this.#giveTokens(installId);
      }
      if (now >= code.expiresAt) throw new Refusal('expired_token');
      const wait = (DEVICE_CODE_POLL_SECONDS - DEVICE_CODE_POLL_LEEWAY_SECONDS) * 1000;
      const tooSoon = code.polledAt !== null && now < code.polledAt + wait;
      code.polledAt = now;
      if (tooSoon) {
        throw new Refusal('slow_down', { retryAfterSeconds: DEVICE_CODE_POLL_SECONDS + 5 });
      }
      agreed();
      throw new Refusal('authorization_pending');
    },

    refreshLicence: ({ body }) => {
      const installId = body.install_id.toLowerCase();
      const token = this.#refreshTokens.get(body.refresh_token);
      if (!token || token.installId !== installId) throw new Refusal('invalid_grant');
      if (token.revoked || this.now.getTime() >= token.until || !this.#devices.has(installId)) {
        throw new Refusal('invalid_grant');
      }
      if (token.superseded) {
        this.#endTokens(installId);
        this.#devices.delete(installId);
        throw new Refusal('refresh_token_reused');
      }
      if (this.#licence.status === 'ended') throw new Refusal('licence_ended');
      if (!token.used) {
        for (const other of this.#refreshTokens.values()) {
          if (other !== token && other.installId === installId) other.superseded = true;
        }
        token.used = true;
      }
      return this.#giveTokens(installId);
    },

    getManifest: ({ query }) => this.#releaseFor(query).signed,

    createDownload: async ({ body }) => {
      const release = this.#releaseFor(body);
      if (body.version !== release.version) throw new Refusal('release_not_found');
      const options = { from: this.now, expiresInSeconds: DOWNLOAD_URL_MINUTES * 60 };
      return {
        url: await this.#files.presignGet(`builds/${GAME}/${release.version}/setup.exe`, options),
        expires_at: new Date(this.now.getTime() + DOWNLOAD_URL_MINUTES * MINUTE).toISOString(),
        file_name: 'setup.exe',
        size: 1_000_000,
        sha256: 'ab'.repeat(32),
      };
    },

    startSession: ({ body, holder }) => {
      const id = body.session_id.toLowerCase();
      const installId = holder?.installId ?? '';
      const started = this.#believed(new Date(body.started_at));
      const session = this.#sessions.get(id) ?? newSession(installId, started);
      if (session.installId !== installId || session.endedAt) throw new Refusal('session_conflict');
      this.#sessions.set(id, session);
      return asContract(id, session);
    },

    sendHeartbeat: ({ params, body, holder }) => {
      const [id, session] = this.#session(params.id, holder);
      if (body.seq > session.lastSeq) {
        if (session.endedAt) throw new Refusal('session_conflict');
        session.lastSeq = body.seq;
        session.covered.add(Math.floor(this.now.getTime() / MINUTE));
      }
      return asContract(id, session);
    },

    endSession: ({ params, body, holder }) => {
      const [id, session] = this.#session(params.id, holder);
      end(session, this.#believed(new Date(body.client_time)));
      return asContract(id, session);
    },

    uploadOfflineSessions: ({ body, holder }) => ({
      results: body.sessions.map((session) => this.#addOfflinePlay(session, holder)),
    }),

    sendEvents: ({ body }) => ({
      results: body.events.map((event) => {
        const id = event.event_id.toLowerCase();
        const status = this.#events.has(id) ? 'duplicate' : 'accepted';
        if (status === 'accepted') this.#events.set(id, event.chapter_id);
        return { event_id: id, status };
      }),
    }),

    reportCrash: async ({ body, holder }) => {
      if (body.game !== GAME) throw new Refusal('game_not_found');
      const id = body.crash_id.toLowerCase();
      const installId = holder?.installId ?? body.install_id.toLowerCase();
      const crash = this.#crashes.get(id) ?? {
        installId,
        signatureHash: body.signature_hash,
        log: body.log
          ? `${GAME}/${id}.log${body.log.content_type === 'text/plain' ? '' : '.gz'}`
          : null,
        reportedAt: this.now.getTime(),
      };
      this.#crashes.set(id, crash);
      const tooOld = this.now.getTime() >= crash.reportedAt + OFFLINE_QUEUE_DAYS * DAY;
      if (!body.log || crash.log === null || crash.installId !== installId || tooOld) {
        return { crash_id: id, upload: null };
      }
      const upload = await this.#files.presignPut(`crash-logs/${crash.log}`, {
        from: this.now,
        expiresInSeconds: CRASH_UPLOAD_MINUTES * 60,
        contentLength: body.log.content_length,
        contentType: body.log.content_type,
      });
      const expires = new Date(this.now.getTime() + CRASH_UPLOAD_MINUTES * MINUTE);
      return {
        crash_id: id,
        upload: { method: 'PUT', ...upload, expires_at: expires.toISOString() },
      };
    },

    getCreatorBadge: () => ({
      enabled: this.#badge.enabled,
      text: `Code ${CODE} - ${SITE}`,
      label: 'Code',
      code: CODE,
      site: SITE,
      tag: BADGE_DISCLOSURE,
      position: null,
      size: 'M',
      opacity: BADGE_OPACITY.default,
      sale_flash: this.#badge.saleFlash,
    }),

    getCreatorBadgeEvents: ({ query }) => {
      const [, digits] = /^c(\d+)$/.exec(query.since ?? '') ?? [];
      const after = digits === undefined ? this.#sales.length : Number(digits);
      const events = this.#sales.slice(after, after + BADGE_EVENTS_AT_ONCE).map((at, i) => ({
        id: `c${after + i + 1}`,
        game: GAME,
        occurred_at: at.toISOString(),
        test: false,
      }));
      const reached = events.length > 0 ? after + events.length : this.#sales.length;
      return { cursor: `c${reached}`, interval: BADGE_POLL_SECONDS, events };
    },
  };

  #giveTokens(installId: string): TokenResponse {
    const issuedAt = new Date(Math.floor(this.now.getTime() / 1000) * 1000);
    const expiresAt = new Date(issuedAt.getTime() + LICENCE_TOKEN_DAYS * DAY);
    const tokenId = randomUUID();
    this.#tokens.set(tokenId, {
      installId,
      from: issuedAt.getTime(),
      until: expiresAt.getTime(),
      revoked: false,
    });
    const { token: refreshToken } = newOpaqueToken('refresh_token');
    this.#refreshTokens.set(refreshToken, {
      installId,
      until: this.now.getTime() + REFRESH_TOKEN_DAYS * DAY,
      used: false,
      superseded: false,
      revoked: false,
    });
    const licence = {
      ...{ issuer: this.issuer, tokenId, issuedAt, expiresAt, installId },
      ...{ entitlementId: this.#licence.id, game: GAME, kind: this.#licence.kind },
    };
    return {
      token_type: 'Bearer',
      licence_token: signLicenceToken(licence, this.#licenceKey),
      expires_in: LICENCE_TOKEN_DAYS * 86_400,
      refresh_token: refreshToken,
    };
  }

  #endTokens(installId: string): void {
    for (const token of [...this.#tokens.values(), ...this.#refreshTokens.values()]) {
      if (token.installId === installId) token.revoked = true;
    }
  }

  /** What this licence gets on a channel now. */
  #releaseFor({ platform, channel }: { platform: string; channel: string }) {
    const { kind } = this.#licence;
    if (channel !== 'stable' && !(channel === 'playtest' && kind === 'playtest')) {
      throw new Refusal('wrong_licence_kind');
    }
    if (!this.#release || platform !== 'windows' || channel !== 'stable') {
      throw new Refusal('release_not_found');
    }
    return this.#release;
  }

  #session(told: string, holder: Holder | null): [string, Session] {
    const id = told.toLowerCase();
    const session = this.#sessions.get(id);
    if (session?.installId !== holder?.installId || !session)
      throw new Refusal('session_not_found');
    return [id, session];
  }

  /** What the device's clock said, where it can be right (as `believed` in `@sp/db`). */
  #believed(told: Date): Date {
    const age = this.now.getTime() - told.getTime();
    return age >= 0 && age <= OFFLINE_QUEUE_DAYS * DAY ? told : this.now;
  }

  #played(): Set<number> {
    return new Set([...this.#sessions.values()].flatMap(({ covered }) => [...covered]));
  }

  /** The rules of `addOfflinePlay` in `@sp/db`, one minute at a time. */
  #addOfflinePlay(told: OfflineSession, holder: Holder | null): SessionResult {
    const id = told.session_id.toLowerCase();
    const installId = holder?.installId ?? '';
    const { counted, ahead, reason } = this.#judge(told, installId);
    const claimed = [...counted, ...ahead];
    const reject = (why: RejectReason): SessionResult => ({
      ...{ session_id: id, status: 'rejected', minutes_added: 0, reason: why },
    });
    if (reason && claimed.length === 0) return reject(reason);
    const session = this.#sessions.get(id) ?? newSession(installId, new Date(told.started_at));
    if (session.installId !== installId) return reject('id_conflict');
    this.#sessions.set(id, session);
    const before = this.#played().size;
    for (const minute of counted) if (!session.ahead.has(minute)) session.covered.add(minute);
    for (const minute of ahead) session.ahead.add(minute);
    if (told.ended_at !== null) end(session, new Date(told.ended_at));
    const lost = claimed.filter((minute) => !session.covered.has(minute)).length;
    const why = reason ?? (lost > 0 ? 'in_future' : undefined);
    return {
      session_id: id,
      status: !why ? 'accepted' : lost < claimed.length ? 'partial' : 'rejected',
      minutes_added: this.#played().size - before,
      ...(why ? { reason: why } : {}),
    };
  }

  #judge(told: OfflineSession, installId: string) {
    const now = this.now.getTime();
    const began = Date.parse(told.started_at);
    const ended = told.ended_at === null ? Infinity : Date.parse(told.ended_at);
    const licensed = [...this.#tokens.values()].filter((token) => token.installId === installId);
    const reasons = new Set<RejectReason>();
    const counted: number[] = [];
    const ahead: number[] = [];
    if (ended < began) return { counted, ahead, reason: 'invalid' as const };
    for (const interval of told.played) {
      const from = Date.parse(interval.from);
      const minutes = Math.floor((Date.parse(interval.to) - from) / MINUTE);
      if (minutes < 0) reasons.add('invalid');
      // No licence token holds that long. The real API counts the part that one does cover.
      if (minutes > 100_000) return { counted: [], ahead: [], reason: 'outside_licence' as const };
      for (let nth = 1; nth <= minutes; nth += 1) {
        const [first, last] = [from + (nth - 1) * MINUTE, from + nth * MINUTE];
        const minute = Math.floor(from / MINUTE) + nth;
        const covers = (token: LicenceToken) => token.from <= first && last <= token.until;
        if (first < began || last > ended) {
          reasons.add('too_long');
        } else if (last > now) {
          reasons.add('in_future');
          ahead.push(minute);
        } else if (licensed.some(covers)) {
          counted.push(minute);
        } else {
          reasons.add('outside_licence');
        }
      }
    }
    return { counted, ahead, reason: ORDER.find((reason) => reasons.has(reason)) };
  }
}

/** Which reason is given when there are several, as in the real API. */
const ORDER: readonly RejectReason[] = ['invalid', 'too_long', 'outside_licence', 'in_future'];

const newLicence = (kind: LicenceKind) => ({ id: randomUUID(), kind, status: 'active' as const });
const eulaOf = (version: string) => ({ version, url: `https://${SITE}/terms/game-licence` });

const asContract = (id: string, { startedAt, lastSeq, endedAt }: Session): PlaySession => ({
  session_id: id,
  started_at: startedAt.toISOString(),
  last_seq: lastSeq,
  ended_at: endedAt?.toISOString() ?? null,
});

const newSession = (installId: string, startedAt: Date): Session => ({
  ...{ installId, startedAt, endedAt: null, lastSeq: 0 },
  ...{ covered: new Set(), ahead: new Set() },
});

/** Ends a session, once: not before it started, nor before its last minute. */
function end(session: Session, told: Date): void {
  const last = Math.max(0, ...session.covered) * MINUTE;
  session.endedAt ??= new Date(Math.max(told.getTime(), session.startedAt.getTime(), last));
}

function readJson(type: string | undefined, bytes: Buffer): unknown {
  if (!/^application\/json\s*(;|$)/i.test(type ?? '')) throw new Refusal('unsupported_media_type');
  if (bytes.length > BODY_LIMIT) throw new Refusal('payload_too_large');
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    throw new Refusal('invalid_request', { message: 'The body is not valid JSON.' });
  }
}

function insist(schema: TSchema, value: unknown, part: string): void {
  const [problem] = Value.Errors(schema, value);
  if (!problem) return;
  throw new Refusal('invalid_request', {
    message: `${part}${problem.instancePath} ${problem.message}`,
  });
}

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function refuse(
  status: number,
  code: string,
  message: string,
  retryAfterSeconds?: number,
): WireAnswer {
  const requestId = randomUUID();
  return {
    status,
    headers: {
      ...JSON_HEADERS,
      'x-request-id': requestId,
      ...(retryAfterSeconds === undefined ? {} : { 'retry-after': String(retryAfterSeconds) }),
    },
    body: Buffer.from(JSON.stringify({ error: { code, message, requestId } })),
  };
}
